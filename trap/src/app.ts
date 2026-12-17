import { setTimeout as delay } from "node:timers/promises";
import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from "fastify";
import { tarpitDelay } from "./config.js";
import { NOT_FOUND_PAGE, fakeAnswer } from "./fake-admin.js";
import { TrapLog, bodyPreview, recordHeaders, recordPath, visitorFrom } from "./trap-log.js";

export interface TrapAppOptions {
  readonly log: TrapLog;
  readonly delayMs: number;
  readonly jitterMs: number;
  readonly maxBodyBytes: number;
  readonly maxConnections: number;
  readonly requestTimeoutMs: number;
  readonly random?: () => number;
  readonly sleep?: (ms: number) => Promise<unknown>;
  readonly now?: () => Date;
}

const HEADERS: Readonly<Record<string, string>> = {
  server: "nginx",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function isLocalHealthCheck(request: FastifyRequest): boolean {
  const ip = request.socket.remoteAddress ?? "";
  const loopback = ip === "::1" || ip.startsWith("127.") || ip.startsWith("::ffff:127.");
  return request.method === "GET" && request.url === "/health" && loopback;
}

function bodyBytes(request: FastifyRequest): number {
  if (Buffer.isBuffer(request.body)) return request.body.length;
  const declared = Number(request.headers["content-length"] ?? 0);
  return Number.isInteger(declared) && declared >= 0 ? declared : 0;
}

/**
 * The fake admin app. Every request waits out the tarpit, gets a fake page or fake data, and is
 * recorded to trap.jsonl. Errors (too-large bodies, bad requests) look like ordinary pages, never
 * like stack traces. Connections, body sizes and request time are all capped.
 */
export function buildTrapApp(options: TrapAppOptions): FastifyInstance {
  const app = Fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: options.maxBodyBytes,
    trustProxy: false,
    requestTimeout: options.requestTimeoutMs,
    connectionTimeout: options.requestTimeoutMs,
    maxRequestsPerSocket: 100,
    return503OnClosing: true,
  });
  app.server.maxConnections = options.maxConnections;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? delay;
  const now = options.now ?? (() => new Date());
  const delays = new WeakMap<FastifyRequest, number>();

  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  // The tarpit: runs for every request, also those that end in an error.
  app.addHook("onSend", async (request, reply, payload) => {
    reply.headers(HEADERS);
    if (isLocalHealthCheck(request)) return payload;
    const wait = tarpitDelay(options.delayMs, options.jitterMs, random);
    delays.set(request, wait);
    await sleep(wait);
    return payload;
  });

  app.addHook("onResponse", async (request, reply) => {
    if (isLocalHealthCheck(request)) return;
    options.log.write({
      ts: now().toISOString(),
      visitor_id: visitorFrom(request.headers["x-visitor-id"]),
      method: request.method.slice(0, 16),
      path: recordPath(request.url),
      status: reply.statusCode,
      headers: recordHeaders(request.headers),
      body_bytes: bodyBytes(request),
      body_preview: bodyPreview(request.body),
      delay_ms: delays.get(request) ?? 0,
    });
  });

  app.setErrorHandler(async (error, _request, reply) => {
    const status = (error as { statusCode?: unknown }).statusCode;
    const code = typeof status === "number" && status >= 400 && status < 500 ? status : 404;
    return reply.code(code).type("text/html; charset=utf-8").send(NOT_FOUND_PAGE);
  });

  app.get("/health", async (request, reply) => {
    if (isLocalHealthCheck(request)) return { service: "trap", status: "ok" };
    const answer = fakeAnswer(request.method, request.url);
    return reply.code(answer.status).type(answer.type).send(answer.body);
  });

  app.setNotFoundHandler(async (request, reply) => {
    const answer = fakeAnswer(request.method, request.url);
    return reply.code(answer.status).type(answer.type).send(answer.body);
  });

  return app;
}
