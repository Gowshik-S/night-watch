import type { FastifyInstance } from "fastify";
import type { z } from "zod";

/** An error with a status and a stable code that is safe to show to the client. */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    readonly details?: readonly ValidationIssue[],
  ) {
    super(code);
    this.name = "HttpError";
  }
}

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

/**
 * One issue as the client sees it. Unknown keys are reported without their names (the names come
 * from the client, so echoing them would reflect attacker input), and so are record keys.
 */
export function describeIssue(issue: z.core.$ZodIssue): ValidationIssue {
  // A bad record key is the last part of its own path: leave it out.
  const parts = issue.code === "invalid_key" ? issue.path.slice(0, -1) : issue.path;
  const path = parts.map((part) => (typeof part === "string" ? part : "[]")).join(".");
  if (issue.code === "unrecognized_keys") return { path, message: "unknown field(s)" };
  if (issue.code === "invalid_key") return { path, message: "invalid key" };
  return { path, message: issue.message };
}

/** Parses `value` with `schema`, or throws a 400 listing what's wrong (never the input itself). */
export function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new HttpError(400, "invalid_request", result.error.issues.map(describeIssue));
}

const STATUS_CODES: Readonly<Record<number, string>> = {
  400: "bad_request",
  401: "unauthorized",
  404: "not_found",
  405: "method_not_allowed",
  409: "conflict",
  413: "payload_too_large",
  415: "unsupported_media_type",
  429: "too_many_requests",
  503: "server_busy",
};

/** Status for any thrown value: its own 4xx/5xx `statusCode`, or 500. */
export function statusOf(error: unknown): number {
  if (typeof error === "object" && error !== null && "statusCode" in error) {
    const status = error.statusCode;
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) {
      return status;
    }
  }
  return 500;
}

export interface ErrorBody {
  readonly error: string;
  readonly details?: readonly ValidationIssue[];
}

/** The response body for an error. Never includes messages or stack traces from inside the app. */
export function errorBody(error: unknown, status: number): ErrorBody {
  if (error instanceof HttpError) {
    return error.details === undefined
      ? { error: error.code }
      : { error: error.code, details: error.details };
  }
  if (status >= 500) return { error: "internal_error" };
  return { error: STATUS_CODES[status] ?? "request_failed" };
}

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};

/** Security headers on every response, JSON errors without internals, and a JSON 404. */
export function harden(app: FastifyInstance): void {
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.headers(SECURITY_HEADERS);
    return payload;
  });
  app.setErrorHandler(async (error, request, reply) => {
    const status = statusOf(error);
    if (status === 503) reply.header("retry-after", "1");
    else if (status >= 500) request.log.error({ err: error }, "request failed");
    // Always JSON, even when a failing handler had already set another content type.
    return reply
      .code(status)
      .type("application/json; charset=utf-8")
      .send(errorBody(error, status));
  });
  app.setNotFoundHandler(async (_request, reply) => reply.code(404).send({ error: "not_found" }));
}
