import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import { outcomeFor, type RequestLogLine, type UserAgentClass } from "@night-watch/shared";
import { harden } from "./http.js";
import type { LimitStore } from "./limits.js";
import type { UnsequencedLine } from "./request-log.js";
import { registerRoutes, type RouteDeps } from "./routes.js";
import { addressFrom, classifyUserAgent, visitorIdFrom } from "./visitor.js";

export interface RequestLog {
  write(line: UnsequencedLine): RequestLogLine;
}

export interface ShopAppDeps extends RouteDeps {
  readonly limits: LimitStore;
  readonly requestLog: RequestLog;
  readonly logger?: FastifyServerOptions["logger"];
  readonly now?: () => Date;
}

interface RequestContext {
  readonly visitorId: string;
  readonly address: string;
  readonly userAgentClass: UserAgentClass;
  limited: boolean;
  resBytes: number;
}

/** JSON bodies other than uploads are small. */
export const JSON_BODY_LIMIT = 64 * 1024;
const MAX_LOGGED_PATH = 2048;

/** Path without the query string (queries can hold secrets, so they're never logged). */
export function logPath(url: string): string {
  const path = url.split("?", 1)[0] ?? "/";
  return (path === "" ? "/" : path).slice(0, MAX_LOGGED_PATH);
}

export function payloadBytes(payload: unknown, contentLength: unknown): number {
  if (typeof payload === "string") return Buffer.byteLength(payload);
  if (Buffer.isBuffer(payload)) return payload.length;
  const fromHeader = Number(contentLength);
  return Number.isInteger(fromHeader) && fromHeader >= 0 ? fromHeader : 0;
}

/**
 * The public demo shop: routes, per-visitor limits and one request-log line per request.
 * Limited visitors are rejected before their body is read, so a flood can't make the shop work.
 */
export function buildShopApp(deps: ShopAppDeps): FastifyInstance {
  const app = Fastify({
    logger: deps.logger ?? false,
    // The request log replaces Fastify's own per-request lines, so app logs stay about the app.
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: JSON_BODY_LIMIT,
    trustProxy: false,
  });
  const now = deps.now ?? (() => new Date());
  const contexts = new WeakMap<FastifyRequest, RequestContext>();

  app.addHook("onRequest", async (request, reply) => {
    const context: RequestContext = {
      visitorId: visitorIdFrom(request.headers["x-visitor-id"]),
      address: addressFrom(request.headers["x-address-group"]),
      userAgentClass: classifyUserAgent(request.headers["user-agent"]),
      limited: false,
      resBytes: 0,
    };
    contexts.set(request, context);
    const admission = deps.limits.admit(context.visitorId);
    if (admission.allowed) return;
    context.limited = true;
    return reply
      .code(429)
      .header("retry-after", String(admission.retryAfterSeconds))
      .send({ error: "too_many_requests" });
  });

  app.addHook("onSend", async (request, reply, payload) => {
    const context = contexts.get(request);
    if (context !== undefined)
      context.resBytes = payloadBytes(payload, reply.getHeader("content-length"));
    return payload;
  });

  app.addHook("onResponse", async (request, reply) => {
    const context = contexts.get(request);
    if (context === undefined) return;
    const reqBytes = Number(request.headers["content-length"] ?? 0);
    deps.requestLog.write({
      ts: now().toISOString(),
      visitor_id: context.visitorId,
      address: context.address,
      method: request.method,
      path: logPath(request.url),
      status: reply.statusCode,
      duration_ms: Math.round(reply.elapsedTime * 100) / 100,
      req_bytes: Number.isInteger(reqBytes) && reqBytes >= 0 ? reqBytes : 0,
      res_bytes: context.resBytes,
      user_agent_class: context.userAgentClass,
      outcome: outcomeFor(reply.statusCode, context.limited),
    });
  });

  harden(app);
  registerRoutes(app, deps);
  return app;
}
