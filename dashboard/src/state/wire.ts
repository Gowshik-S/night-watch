/**
 * Checks what the browser receives from the read-only API before it reaches the reducer, with Zod.
 * Anything that is not the expected shape is dropped, never trusted.
 */
import { z } from "zod";
import { morningSummarySchema, type MorningSummary } from "./morning.js";
import { ZERO_COUNTERS } from "./ops.js";
import { asPayload } from "./payload.js";
import type { NightSummary } from "./summary.js";
import type { TrafficRow } from "./traffic.js";
import type { NightCounters, WireEvent } from "./types.js";

/** An event's payload: any JSON object (a non-object reads as an empty payload). */
const payload = z.unknown().transform(asPayload);

export const wireEventSchema = z.object({
  id: z.int().min(1),
  type: z.string(),
  incidentId: z.int().nullable(),
  actionId: z.string().nullable(),
  data: payload,
  createdAtMs: z.int(),
}) satisfies z.ZodType<WireEvent>;

export function parseWireEvent(value: unknown): WireEvent | null {
  const parsed = wireEventSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** One SSE `data:` line; null for anything that is not a valid event. */
export function parseEventMessage(text: string): WireEvent | null {
  try {
    return parseWireEvent(JSON.parse(text));
  } catch {
    return null;
  }
}

const trafficRowSchema = z.object({
  id: z.int(),
  windowStartMs: z.int(),
  windowMs: z.int(),
  requests: z.int(),
  /** Requests refused with 429; an older API that does not send it means none. */
  limited: z.int().default(0),
}) satisfies z.ZodType<TrafficRow>;

/** The valid rows of a `/api/traffic` page; invalid rows are dropped one by one. */
export function parseTrafficRows(value: unknown): TrafficRow[] {
  const rows = asPayload(value).rows;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((item) => {
    const row = trafficRowSchema.safeParse(item);
    return row.success ? [row.data] : [];
  });
}

const count = z.number().nonnegative();
const counterShape = Object.fromEntries(
  Object.keys(ZERO_COUNTERS).map((key) => [key, count]),
) as Record<keyof NightCounters, typeof count>;

const liveSummarySchema = z.object({
  nightId: z.string(),
  firstEventMs: z.number().nullable(),
  lastEventMs: z.number().nullable(),
  counters: z.object(counterShape),
  verdicts: z.object({ attack: count, real_rush: count, unclear: count, undecided: count }),
  attackTypes: z.record(z.string(), count),
  rushesLetThrough: count,
  fixes: z.array(
    z.object({
      incidentId: z.int(),
      status: z.enum(["requested", "running", "checking", "pr_opened", "failed"]),
      weakness: z.string().nullable(),
      prUrl: z.string().nullable(),
      checksPassed: count,
      checksTotal: count,
    }),
  ),
  needsYou: z.array(z.string()),
  report: z
    .object({
      nightId: z.string().nullable(),
      path: z.string().nullable(),
      writtenAtMs: z.number(),
      writer: z.string().nullable(),
      delivered: z.boolean().nullable(),
      channel: z.string().nullable(),
      savings: z
        .object({
          blockedRequests: count,
          trappedRequests: count,
          computeSeconds: count.nullable(),
          megabytes: count.nullable(),
        })
        .nullable(),
    })
    .nullable(),
}) satisfies z.ZodType<NightSummary>;

/** `/api/summary/:nightId`: the live summary from the events and the Reporter's, once written. */
const summaryResponseSchema = z.object({
  summary: liveSummarySchema,
  morning: morningSummarySchema.nullable().default(null),
});

export interface SummaryResponse {
  readonly summary: NightSummary;
  readonly morning: MorningSummary | null;
}

export function parseSummaryResponse(value: unknown): SummaryResponse | null {
  const parsed = summaryResponseSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** `/api/night-shift/:nightId`: the agents' night-shift log (log is null until it is written). */
const nightShiftResponseSchema = z.object({
  night_id: z.string(),
  log: z
    .object({ lines: z.array(z.string().max(500)).max(1000), truncated: z.boolean() })
    .nullable(),
});

export interface NightShiftResponse {
  readonly nightId: string;
  readonly lines: readonly string[];
  readonly truncated: boolean;
}

export function parseNightShiftResponse(value: unknown): NightShiftResponse | null {
  const parsed = nightShiftResponseSchema.safeParse(value);
  if (!parsed.success) return null;
  return {
    nightId: parsed.data.night_id,
    lines: parsed.data.log?.lines ?? [],
    truncated: parsed.data.log?.truncated ?? false,
  };
}
