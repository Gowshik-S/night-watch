import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import { outcomeFor, type RequestLogLine, type UserAgentClass } from "@night-watch/shared";
import { bodyCarrier, decoyLogFields, keyCarriers, type DecoyKeyStore } from "./decoy-keys.js";
import { registerDecoyRoutes } from "./decoy-routes.js";
import { harden } from "./http.js";
import type { LimitStore } from "./limits.js";
import type { PublicMode } from "./public-mode.js";
import type { UnsequencedLine } from "./request-log.js";
import { registerRoutes, type RouteDeps } from "./routes.js";
import { isCacheableAsset } from "./store/assets.js";
import { wantsHtml } from "./store/respond.js";
import { errorPage, notFoundPage, registerStoreRoutes } from "./store/routes.js";
import type { TrapProxy } from "./trap-proxy.js";
import {
  ConnectionIds,
  addressFrom,
  classifyUserAgent,
  isLoopback,
  visitorIdFrom,
} from "./visitor.js";

export interface RequestLog {
  write(line: UnsequencedLine): RequestLogLine;
}

export interface ShopAppDeps extends RouteDeps {
  readonly limits: LimitStore;
  readonly requestLog: RequestLog;
  /** This process's boot ID; visitors without a usable header get per-connection IDs under it. */
  readonly bootId: string;
  readonly logger?: FastifyServerOptions["logger"];
  readonly now?: () => Date;
  /** Time a client has to send a whole request (Fastify `requestTimeout`). */
  readonly requestTimeoutMs?: number;
  /** How long an idle connection may stay open (Fastify `connectionTimeout`). */
  readonly connectionTimeoutMs?: number;
  /** Phase 5: the decoy key served in the fake config files and recognised in any request. */
  readonly decoyKeys?: DecoyKeyStore;
  /** Phase 5: where trapped visitors' requests go; without it, a trap acts as slow_down. */
  readonly trap?: TrapProxy | undefined;
  /**
   * Public mode: client headers from the internet are ignored and visitors are identified by their
   * (pseudonymous) address. Without it, the demo trusts X-Visitor-Id and X-Address-Group.
   */
  readonly publicMode?: PublicMode | undefined;
}

interface RequestContext {
  readonly visitorId: string;
  readonly address: string;
  readonly userAgentClass: UserAgentClass;
  limited: boolean;
  resBytes: number;
  decoyKeyId: string | undefined;
  trapped: boolean;
}

/** JSON bodies other than uploads are small. */
export const JSON_BODY_LIMIT = 64 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_CONNECTION_TIMEOUT_MS = 30_000;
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
 * Health checks from this machine (the Docker healthcheck runs inside the container) are neither
 * limited nor logged, so they never show up as traffic. A connection from this machine comes from
 * a loopback address, or from the address it arrived on (in Docker the shop listens only on its
 * `shop` network address, so its healthcheck connects to itself there).
 */
export function isLocalHealthCheck(
  method: string,
  url: string,
  ip: string | undefined,
  localIp?: string,
): boolean {
  if (method !== "GET" || logPath(url) !== "/health") return false;
  return isLoopback(ip) || (ip !== undefined && ip === localIp);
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
    requestTimeout: deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    connectionTimeout: deps.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS,
  });
  const now = deps.now ?? (() => new Date());
  const contexts = new WeakMap<FastifyRequest, RequestContext>();
  const connections = new ConnectionIds(deps.bootId);

  app.addHook("onRequest", async (request, reply) => {
    const { remoteAddress, localAddress } = request.socket;
    if (isLocalHealthCheck(request.method, request.url, remoteAddress, localAddress)) return;
    const userAgentClass = classifyUserAgent(request.headers["user-agent"]);
    const identity = deps.publicMode?.identify(
      remoteAddress,
      request.headers["x-forwarded-for"],
      userAgentClass,
    );
    const context: RequestContext = {
      visitorId:
        identity?.visitorId ??
        visitorIdFrom(request.headers["x-visitor-id"], connections.idFor(request.socket)),
      address: identity?.address ?? addressFrom(request.headers["x-address-group"]),
      userAgentClass,
      limited: false,
      resBytes: 0,
      decoyKeyId: deps.decoyKeys?.match(keyCarriers(request.headers, request.url)),
      trapped: false,
    };
    contexts.set(request, context);
    // Trapped visitors count against the same window as slow_down ones, so a trapped flood is
    // also slowed; without a trap app, a trap simply acts as slow_down.
    const admission = deps.limits.admit(context.visitorId);
    if (admission.allowed && admission.limit?.kind === "trap" && deps.trap !== undefined) {
      context.trapped = true;
      return deps.trap.forward(request, reply, context.visitorId);
    }
    if (admission.allowed) return;
    context.limited = true;
    return reply
      .code(429)
      .header("retry-after", String(admission.retryAfterSeconds))
      .send({ error: "too_many_requests" });
  });

  // Phase 5: a decoy key can also arrive in a JSON body, which is parsed by now.
  app.addHook("preHandler", (request, _reply, done) => {
    const context = contexts.get(request);
    if (context?.decoyKeyId === undefined && context !== undefined)
      context.decoyKeyId = deps.decoyKeys?.match([bodyCarrier(request.body)]);
    done();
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
      // A 429 from the shop itself (such as the failed-login limit) is a limit too.
      outcome: outcomeFor(
        reply.statusCode,
        context.limited || (reply.statusCode === 429 && !context.trapped),
      ),
      ...decoyLogFields(logPath(request.url), context.decoyKeyId, context.trapped),
    });
  });

  harden(app, {
    wantsHtml: (request) => wantsHtml(request.headers),
    error: errorPage,
    notFound: notFoundPage,
    cacheable: isCacheableAsset,
  });
  registerRoutes(app, { ...deps, visitorOf: (request) => contexts.get(request)?.visitorId });
  registerStoreRoutes(app, { secureCookies: deps.publicMode !== undefined });
  if (deps.decoyKeys !== undefined) registerDecoyRoutes(app, deps.decoyKeys);
  return app;
}
