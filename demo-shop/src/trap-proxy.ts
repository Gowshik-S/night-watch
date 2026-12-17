import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { Transform, pipeline, type TransformCallback } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "./http.js";

export interface TrapProxyOptions {
  /** Base URL of the trap app (Docker: only on the `trap` network). */
  readonly url: string;
  /** Longest a whole proxied exchange may take. */
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly maxResponseBytes: number;
  /** Never forwarded: any header carrying it is dropped. */
  readonly internalToken?: string | undefined;
}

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

const BUSY = { error: "server_busy" } as const;

/**
 * Sends a trapped visitor's request to the trap app and streams the answer back, with a time limit
 * and size caps both ways. The path goes to the trap host as is (never resolved as a URL, so it
 * can't point anywhere else). Any failure looks like an ordinary busy server.
 */
export class TrapProxy {
  private readonly base: URL;

  constructor(private readonly options: TrapProxyOptions) {
    this.base = new URL(options.url);
  }

  async forward(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const declared = Number(request.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > this.options.maxBodyBytes)
      return reply.code(413).send({ error: "payload_too_large" });
    let upstream: { response: IncomingMessage; done: () => void };
    try {
      upstream = await this.send(request);
    } catch {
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

  private send(request: FastifyRequest): Promise<{ response: IncomingMessage; done: () => void }> {
    const { base, options } = this;
    return new Promise((resolve, reject) => {
      const path = request.url.startsWith("/") ? request.url : "/";
      const headers = filterHeaders(request.headers, ["host"], options.internalToken);
      const outgoing = httpRequest({
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port,
        path,
        method: request.method,
        headers: { ...headers, host: base.host },
      });
      const timer = setTimeout(() => {
        outgoing.destroy(new Error("trap timed out"));
      }, options.timeoutMs);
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
      pipeline(request.raw, byteCap(options.maxBodyBytes), outgoing, (error) => {
        if (error) outgoing.destroy(error);
      });
    });
  }
}
