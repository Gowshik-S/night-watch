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

/** A demo-shop process start: random, so `seq` from different starts never mix. */
export const BOOT_ID_PATTERN = /^[0-9a-f]{16}$/;
export const bootIdSchema = z.string().regex(BOOT_ID_PATTERN, "must be 16 lowercase hex digits");

/**
 * The request log is a series of segments that are never renamed: `requests-<boot_id>-<n>.jsonl`.
 * `n` counts up across the whole folder (it carries on after a restart), so sorting by `n` gives
 * the order the segments were written in. A segment is finished once a later one exists.
 */
export const SEGMENT_NAME_PATTERN = /^requests-([0-9a-f]{16})-(\d{8})\.jsonl$/;
export const MAX_SEGMENT_NUMBER = 99_999_999;

export interface SegmentName {
  readonly name: string;
  readonly bootId: string;
  readonly n: number;
}

export function segmentName(bootId: string, n: number): string {
  if (!BOOT_ID_PATTERN.test(bootId)) throw new Error("segmentName: bad boot_id");
  if (!Number.isInteger(n) || n < 0 || n > MAX_SEGMENT_NUMBER)
    throw new Error("segmentName: bad segment number");
  return `requests-${bootId}-${String(n).padStart(8, "0")}.jsonl`;
}

/** Parses a segment file name, or undefined for any other file. */
export function parseSegmentName(name: string): SegmentName | undefined {
  const match = SEGMENT_NAME_PATTERN.exec(name);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { name, bootId: match[1], n: Number(match[2]) };
}

/** Segment file names in write order (by `n`; ties, which never happen, by name). */
export function sortSegments(names: readonly string[]): SegmentName[] {
  return names
    .map(parseSegmentName)
    .filter((s): s is SegmentName => s !== undefined)
    .sort((a, b) => a.n - b.n || a.name.localeCompare(b.name));
}

/** One line of the demo shop's request log (a segment). Agents read only this. */
export const requestLogLineSchema = z.strictObject({
  /** When the response finished. */
  ts: isoTimestampSchema,
  /** Which demo-shop process wrote the line. `(boot_id, seq)` is unique. */
  boot_id: bootIdSchema,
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
  /** Phase 5: the request asked for a decoy page (see shared/src/decoys.ts), and which one. */
  decoy: z.literal(true).optional(),
  decoy_name: z.string().min(1).max(32).optional(),
  /** Phase 5: the request carried a current or retired decoy key, and that key's short ID. */
  decoy_key_used: z.literal(true).optional(),
  decoy_key_id: z
    .string()
    .regex(/^[0-9a-f]{12}$/)
    .optional(),
  /** Phase 5: the visitor was trapped, so the trap app answered instead of the shop. */
  trapped: z.literal(true).optional(),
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
