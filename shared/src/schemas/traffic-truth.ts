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

/**
 * One line of `traffic-truth.jsonl`: what the traffic script really sent in one wave.
 * Ground truth for scoring. The agents must never read it.
 */
export const trafficTruthLineSchema = z.strictObject({
  wave_id: identifierSchema,
  pattern: z.enum(TRAFFIC_PATTERNS),
  started_at: isoTimestampSchema,
  ended_at: isoTimestampSchema,
  visitor_ids: z.array(identifierSchema).min(1),
  /** The wave's address group, or `mixed` when its visitors use different addresses. */
  address: identifierSchema,
  expected_verdict: z.enum(EXPECTED_VERDICTS),
});

export type TrafficTruthLine = z.infer<typeof trafficTruthLineSchema>;
