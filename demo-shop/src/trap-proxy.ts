import {
  Agent,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import type { Readable } from "node:stream";
import { Transform, pipeline, type TransformCallback } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "./http.js";
import { TrySemaphore } from "./semaphore.js";

export interface TrapProxyOptions {
  /** Base URL of the trap app (Docker: only on the `trap` network). */
  readonly url: string;
  /** Longest a whole proxied exchange may take. */
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly maxResponseBytes: number;
  /** Never forwarded: any header carrying it is dropped. */
  readonly internalToken?: string | undefined;
  /** Proxied requests in flight at once, over all visitors; more get 503. */
  readonly maxInFlight?: number;
  /** Proxied requests in flight at once for one visitor; more get 503. */
  readonly maxInFlightPerVisitor?: number;
}

export const DEFAULT_TRAP_MAX_IN_FLIGHT = 16;
export const DEFAULT_TRAP_MAX_IN_FLIGHT_PER_VISITOR = 2;

/** Headers that belong to one connection and are never forwarded (RFC 9110, section 7.6.1). */
export const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

type Headers = Record<string, string | string[]>;

function connectionListed(headers: IncomingHttpHeaders): Set<string> {
  const value = headers.connection;
  const text = Array.isArray(value) ? value.join(",") : (value ?? "");
  return new Set(
    text
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== ""),
  );
}

/** Headers without hop-by-hop ones, those named in `Connection`, `drop`, and any carrying `secret`. */
export function filterHeaders(
  headers: IncomingHttpHeaders,
  drop: readonly string[] = [],
  secret?: string,
): Headers {
  const listed = connectionListed(headers);
  const out: Headers = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(lower) || listed.has(lower) || drop.includes(lower))
      continue;
    const text = Array.isArray(value) ? value.join(",") : value;
    if (secret !== undefined && secret !== "" && text.includes(secret)) continue;
    out[lower] = value;
  }
  return out;
}

/** The error a byte cap fails with; its 503 makes the shop answer like an ordinary busy server. */
export class SizeCapError extends HttpError {
  constructor() {
    super(503, "server_busy");
    this.message = "size cap exceeded";
    this.name = "SizeCapError";
  }
}

/** Passes bytes through until more than `max` have gone by, then fails. */
export function byteCap(max: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback: TransformCallback) {
      seen += chunk.length;
      if (seen > max) callback(new SizeCapError());
      else callback(null, chunk);
    },
  });
}

/**
 * Reads a whole request body, failing with SizeCapError past `max` bytes. The body is buffered so
 * it always reaches the trap with an explicit Content-Length: a body streamed on a GET, HEAD,
 * DELETE or OPTIONS request would go out without framing and the trap would read it as a second
 * request (request smuggling).
 */
export function readCapped(stream: Readable, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    pipeline(stream, byteCap(max), (error) => {
      if (error) reject(error);
      else resolve(Buffer.concat(chunks));
    }).on("data", (chunk: Buffer) => chunks.push(chunk));
  });
}

/** Counts in-flight requests per key, refusing more than `max` for one key. */
export class PerKeySlots {
  private readonly active = new Map<string, number>();

  constructor(readonly max: number) {}

  inUse(key: string): number {
    return this.active.get(key) ?? 0;
  }

  /** A release function (safe to call twice) when the key has a free slot, else undefined. */
  tryAcquire(key: string): (() => void) | undefined {
    const count = this.inUse(key);
    if (count >= this.max) return undefined;
    this.active.set(key, count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = this.inUse(key) - 1;
      if (left <= 0) this.active.delete(key);
      else this.active.set(key, left);
    };
  }
}

const BUSY = { error: "server_busy" } as const;

/**
 * Sends a trapped visitor's request to the trap app and streams the answer back, with a time limit,
 * size caps both ways and caps on requests in flight (per visitor and overall). The path goes to
 * the trap host as is (never resolved as a URL, so it can't point anywhere else). Each exchange
 * uses its own connection (no keep-alive), so nothing one request sends can leak into another's.
 * Any failure looks like an ordinary busy server.
 */
export class TrapProxy {
  private readonly base: URL;
  private readonly agent = new Agent({ keepAlive: false });
  private readonly global: TrySemaphore;
  private readonly perVisitor: PerKeySlots;

  constructor(private readonly options: TrapProxyOptions) {
    this.base = new URL(options.url);
    this.global = new TrySemaphore(options.maxInFlight ?? DEFAULT_TRAP_MAX_IN_FLIGHT);
    this.perVisitor = new PerKeySlots(
      options.maxInFlightPerVisitor ?? DEFAULT_TRAP_MAX_IN_FLIGHT_PER_VISITOR,
    );
  }

  /** Requests in flight now, over all visitors. */
  get inFlight(): number {
    return this.global.inUse;
  }

  /** Closes the proxy's connections to the trap. */
  close(): void {
    this.agent.destroy();
  }

  /**
   * Forwards the request as the visitor the shop resolved (`visitorId`), never as whatever
   * `X-Visitor-Id` the client sent.
   */
  async forward(
    request: FastifyRequest,
    reply: FastifyReply,
    visitorId: string,
  ): Promise<FastifyReply> {
    const declared = Number(request.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > this.options.maxBodyBytes)
      return reply.code(413).send({ error: "payload_too_large" });
    const releaseVisitor = this.perVisitor.tryAcquire(visitorId);
    const releaseGlobal = releaseVisitor === undefined ? undefined : this.global.tryAcquire();
    const release = (): void => {
      releaseGlobal?.();
      releaseVisitor?.();
    };
    if (releaseGlobal === undefined) {
      release();
      return reply.code(503).header("retry-after", "1").send(BUSY);
    }
    reply.raw.once("finish", release);
    reply.raw.once("close", release);
    try {
      return await this.exchange(request, reply, visitorId);
    } catch (error) {
      release();
      throw error;
    }
  }

  private async exchange(
    request: FastifyRequest,
    reply: FastifyReply,
    visitorId: string,
  ): Promise<FastifyReply> {
    let upstream: { response: IncomingMessage; done: () => void };
    try {
      upstream = await this.send(request, visitorId);
    } catch (error) {
      if (error instanceof SizeCapError)
        return reply.code(413).send({ error: "payload_too_large" });
      return reply.code(503).header("retry-after", "1").send(BUSY);
    }
    const { response, done } = upstream;
    const length = Number(response.headers["content-length"]);
    if (Number.isFinite(length) && length > this.options.maxResponseBytes) {
      response.destroy();
      done();
      return reply.code(503).header("retry-after", "1").send(BUSY);
    }
    const body = pipeline(response, byteCap(this.options.maxResponseBytes), () => {
      done();
    });
    return reply
      .code(response.statusCode ?? 502)
      .headers(filterHeaders(response.headers, ["set-cookie"]))
      .send(body);
  }

  private async send(
    request: FastifyRequest,
    visitorId: string,
  ): Promise<{ response: IncomingMessage; done: () => void }> {
    const { base, options } = this;
    const started = Date.now();
    const body = await withTimeout(
      readCapped(request.raw, options.maxBodyBytes),
      options.timeoutMs,
      () => request.raw.destroy(),
    );
    const left = Math.max(1, options.timeoutMs - (Date.now() - started));
    return new Promise((resolve, reject) => {
      const path = request.url.startsWith("/") ? request.url : "/";
      const headers = filterHeaders(
        request.headers,
        ["host", "content-length", "x-visitor-id"],
        options.internalToken,
      );
      const outgoing = httpRequest({
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port,
        path,
        method: request.method,
        agent: this.agent,
        headers: {
          ...headers,
          host: base.host,
          "x-visitor-id": visitorId,
          "content-length": String(body.length),
        },
      });
      const timer = setTimeout(() => {
        outgoing.destroy(new Error("trap timed out"));
      }, left);
      timer.unref();
      const done = (): void => {
        clearTimeout(timer);
      };
      outgoing.once("response", (response) => {
        resolve({ response, done });
      });
      outgoing.on("error", (error) => {
        done();
        reject(error);
      });
      outgoing.end(body);
    });
  }
}

/** Settles like `promise`, or rejects after `ms` (calling `onTimeout` first). */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error("trap timed out"));
    }, ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
