/**
 * The read-only events API. Only GET routes exist (Fastify adds HEAD): there is no route that
 * writes anything, and the database is opened read-only (see reader.ts).
 */
import type { NightRules } from "@night-watch/shared";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { nightIdFor, nightWindow } from "../state/night.js";
import { replay } from "../state/reducer.js";
import { summarize } from "../state/summary.js";
import type { TrafficRow } from "../state/traffic.js";
import type { WireEvent } from "../state/types.js";
import type { DashboardConfig } from "./config.js";
import { readMorningSummary } from "./morning.js";
import { readNightShift } from "./night-shift.js";
import { startCursor, streamEvents, type StreamSource } from "./sse.js";
import { registerStatic } from "./static.js";

export const SERVICE_NAME = "dashboard";
export const PAGE_LIMIT = 500;
export const MAX_PAGE_LIMIT = 2000;

export interface DashboardReader extends StreamSource {
  readonly ready: boolean;
  eventsBetween(fromMs: number, toMs: number): WireEvent[];
  latestEventId(): number | null;
  traffic(after: number, limit: number): TrafficRow[];
}

export interface RouteInfo {
  readonly method: string;
  readonly url: string;
}

export interface DashboardApp {
  readonly app: FastifyInstance;
  /** Every route registered, for the "no write routes" check. */
  readonly routes: readonly RouteInfo[];
}

export type AppConfig = Pick<
  DashboardConfig,
  "webDir" | "devOrigin" | "pollMs" | "heartbeatMs" | "maxClients"
> & {
  /** Where the Reporter's `<night-id>/summary.json` files are; null: never read one. */
  readonly runsDir: string | null;
  /** Night time zone and cutoff, the agents' own (default 12:00 UTC). */
  readonly night?: NightRules;
};

/** Headers every response carries (the SSE stream sets them itself). */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
};

/** CORS is off, except for the configured local dev origin. */
export function corsHeaders(
  origin: string | undefined,
  devOrigin: string | null,
): Record<string, string> {
  return devOrigin !== null && origin === devOrigin
    ? { "access-control-allow-origin": devOrigin, vary: "Origin" }
    : {};
}

const cursorQuery = {
  type: "object",
  properties: {
    after: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: MAX_PAGE_LIMIT },
  },
  additionalProperties: false,
} as const;

const nightParams = (pattern: string) =>
  ({
    type: "object",
    properties: { nightId: { type: "string", pattern } },
    required: ["nightId"],
  }) as const;

interface CursorQuery {
  readonly after?: number;
  readonly limit?: number;
}

export function buildDashboardApp(
  reader: DashboardReader,
  config: AppConfig,
  logger: FastifyServerOptions["logger"] = false,
): DashboardApp {
  const app = Fastify({ logger });
  const routes: RouteInfo[] = [];
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) routes.push({ method, url: route.url });
  });
  app.addHook("onRequest", async (request, reply) => {
    reply.headers({
      ...SECURITY_HEADERS,
      ...corsHeaders(request.headers.origin, config.devOrigin),
    });
  });

  const health = () => ({
    service: SERVICE_NAME,
    status: "ok" as const,
    database: reader.ready ? "ready" : "waiting",
    latest_event_id: reader.latestEventId(),
  });
  app.get("/health", health);
  app.get("/api/health", health);

  app.get<{ Querystring: CursorQuery }>(
    "/api/events",
    { schema: { querystring: cursorQuery } },
    async (request, reply) => {
      if (!reader.ready)
        return reply.code(503).header("retry-after", "2").send({ error: "database_unavailable" });
      const after = request.query.after ?? 0;
      const limit = request.query.limit ?? PAGE_LIMIT;
      const events = reader.events(after, limit);
      return { events, last_id: events.at(-1)?.id ?? after, has_more: events.length === limit };
    },
  );

  app.get<{ Querystring: CursorQuery }>(
    "/api/traffic",
    { schema: { querystring: cursorQuery } },
    (request) => {
      const after = request.query.after ?? 0;
      const limit = request.query.limit ?? MAX_PAGE_LIMIT;
      const rows = reader.traffic(after, limit);
      return { rows, last_id: rows.at(-1)?.id ?? after, has_more: rows.length === limit };
    },
  );

  /** `latest`: the night of the newest event (`all` while there is none). */
  const resolveNight = (nightId: string): string => {
    if (nightId !== "latest") return nightId;
    const latest = reader.latestEventId();
    const last = latest === null ? undefined : reader.events(latest - 1, 1)[0];
    return last === undefined ? "all" : nightIdFor(last.createdAtMs, config.night);
  };

  // The agents' night-shift log for a night, read only (null until the agents have written it).
  app.get<{ Params: { nightId: string } }>(
    "/api/night-shift/:nightId",
    { schema: { params: nightParams("^(?:latest|\\d{4}-\\d{2}-\\d{2})$") } },
    (request) => {
      const nightId = resolveNight(request.params.nightId);
      return { night_id: nightId, log: readNightShift(config.runsDir, nightId) };
    },
  );

  app.get<{ Params: { nightId: string } }>(
    "/api/summary/:nightId",
    {
      schema: { params: nightParams("^(?:all|latest|\\d{4}-\\d{2}-\\d{2})$") },
    },
    (request, reply) => {
      const nightId = resolveNight(request.params.nightId);
      const window = nightWindow(nightId, config.night);
      if (window === null) {
        reply.code(400);
        return { error: "invalid_night_id" };
      }
      const state = replay(reader.eventsBetween(window.fromMs, window.toMs));
      // The Reporter's own numbers, once it has written the night's report.
      const morning = readMorningSummary(config.runsDir, nightId);
      return { window, summary: summarize(state, nightId), morning };
    },
  );

  const streams = new Set<AbortController>();
  app.addHook("preClose", (done) => {
    for (const controller of streams) controller.abort();
    done();
  });
  app.get<{ Querystring: { after?: number } }>(
    "/api/stream",
    {
      schema: {
        querystring: {
          type: "object",
          properties: { after: { type: "integer", minimum: 0 } },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      if (streams.size >= config.maxClients) {
        return reply.code(503).header("retry-after", "5").send({ error: "too_many_streams" });
      }
      const from = startCursor(request.headers["last-event-id"], request.query.after);
      const controller = new AbortController();
      streams.add(controller);
      reply.raw.once("close", () => {
        controller.abort();
      });
      reply.hijack();
      const headers = {
        ...SECURITY_HEADERS,
        ...corsHeaders(request.headers.origin, config.devOrigin),
      };
      await streamEvents(
        reply.raw,
        from,
        reader,
        { pollMs: config.pollMs, heartbeatMs: config.heartbeatMs, batch: PAGE_LIMIT, headers },
        controller.signal,
      ).finally(() => {
        streams.delete(controller);
      });
      return reply;
    },
  );

  if (config.webDir !== null) registerStatic(app, config.webDir);
  return { app, routes };
}
