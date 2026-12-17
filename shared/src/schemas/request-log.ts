import { z } from "zod";
import { identifierSchema, isoTimestampSchema } from "./common.js";

export const USER_AGENT_CLASSES = ["browser", "script", "unknown"] as const;
export type UserAgentClass = (typeof USER_AGENT_CLASSES)[number];

/**
 * What happened to a request: `limited` when a limit rejected it (429), `error` for any other
 * status of 400 or more, `ok` otherwise.
 */
export const REQUEST_OUTCOMES = ["ok", "limited", "error"] as const;
export type RequestOutcome = (typeof REQUEST_OUTCOMES)[number];

/** One line of the demo shop's request log (`requests.jsonl`). Agents read only this. */
export const requestLogLineSchema = z.strictObject({
  /** When the response finished. */
  ts: isoTimestampSchema,
  /** Write order within one demo-shop process. Order by this, not by `ts`. */
  seq: z.int().nonnegative(),
  visitor_id: identifierSchema,
  /** Shared address group (many visitors can sit behind one address). */
  address: identifierSchema,
  method: z.string().min(1).max(16),
  path: z.string().min(1).max(2048),
  status: z.int().min(100).max(599),
  duration_ms: z.number().nonnegative(),
  req_bytes: z.int().nonnegative(),
  res_bytes: z.int().nonnegative(),
  user_agent_class: z.enum(USER_AGENT_CLASSES),
  outcome: z.enum(REQUEST_OUTCOMES),
});

export type RequestLogLine = z.infer<typeof requestLogLineSchema>;

/** Parses one JSON line of the request log; throws on bad JSON or a line that doesn't match. */
export function parseRequestLogLine(line: string): RequestLogLine {
  return requestLogLineSchema.parse(JSON.parse(line));
}

export function outcomeFor(status: number, limited: boolean): RequestOutcome {
  if (limited) return "limited";
  return status >= 400 ? "error" : "ok";
}
