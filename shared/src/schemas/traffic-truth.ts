import { z } from "zod";
import { identifierSchema, isoTimestampSchema } from "./common.js";

export const TRAFFIC_PATTERNS = [
  "student-rush",
  "bot-flood",
  "scanner",
  "password-guessing",
  "quiet",
] as const;

export type TrafficPattern = (typeof TRAFFIC_PATTERNS)[number];

export function isTrafficPattern(value: string): value is TrafficPattern {
  return (TRAFFIC_PATTERNS as readonly string[]).includes(value);
}

export const EXPECTED_VERDICTS = ["attack", "real_rush", "normal"] as const;
export type ExpectedVerdict = (typeof EXPECTED_VERDICTS)[number];

/** The verdict the agents should reach for each pattern. Used only to score them afterwards. */
export const EXPECTED_VERDICT: Readonly<Record<TrafficPattern, ExpectedVerdict>> = {
  "student-rush": "real_rush",
  "bot-flood": "attack",
  scanner: "attack",
  "password-guessing": "attack",
  quiet: "normal",
};

const waveFields = {
  /** Random per traffic run, so wave IDs from different runs never collide. */
  run_id: identifierSchema,
  wave_id: identifierSchema,
  pattern: z.enum(TRAFFIC_PATTERNS),
  started_at: isoTimestampSchema,
  /** The wave's address group, or `mixed` when its visitors use different addresses. */
  address: identifierSchema,
  expected_verdict: z.enum(EXPECTED_VERDICTS),
};

/** Written when a wave starts, so a run that is killed mid-wave still leaves a trace. */
export const waveStartedLineSchema = z.strictObject({
  event: z.literal("started"),
  ...waveFields,
});

/** Written when a wave ends: only the visitors that really sent requests are listed. */
export const waveEndedLineSchema = z.strictObject({
  event: z.literal("ended"),
  ...waveFields,
  ended_at: isoTimestampSchema,
  visitor_ids: z.array(identifierSchema),
  /** Requests that got a response, and requests that failed without one. */
  sent: z.int().nonnegative(),
  failed: z.int().nonnegative(),
});

/**
 * One line of `traffic-truth.jsonl`: what the traffic script really sent. Ground truth for scoring,
 * kept in its own folder (`NW_TRUTH_DIR`), never in the request-log folder. The agents must never
 * read it.
 */
export const trafficTruthLineSchema = z.discriminatedUnion("event", [
  waveStartedLineSchema,
  waveEndedLineSchema,
]);

export type WaveStartedLine = z.infer<typeof waveStartedLineSchema>;
export type WaveEndedLine = z.infer<typeof waveEndedLineSchema>;
export type TrafficTruthLine = z.infer<typeof trafficTruthLineSchema>;
