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

/** SSH drills against the decoy SSH server (docs/12-phase-ssh-watch.md), not against the shop. */
export const SSH_DRILL_PATTERNS = ["ssh-guessing", "ssh-intruder"] as const;
export type SshDrillPattern = (typeof SSH_DRILL_PATTERNS)[number];

export function isSshDrillPattern(value: string): value is SshDrillPattern {
  return (SSH_DRILL_PATTERNS as readonly string[]).includes(value);
}

/** Every pattern a truth line can name: the web patterns and the SSH drills. */
export const TRUTH_PATTERNS = [...TRAFFIC_PATTERNS, ...SSH_DRILL_PATTERNS] as const;
export type TruthPattern = (typeof TRUTH_PATTERNS)[number];

export const EXPECTED_VERDICTS = ["attack", "real_rush", "normal"] as const;
export type ExpectedVerdict = (typeof EXPECTED_VERDICTS)[number];

/** The verdict the agents should reach for each pattern. Used only to score them afterwards. */
export const EXPECTED_VERDICT: Readonly<Record<TruthPattern, ExpectedVerdict>> = {
  "student-rush": "real_rush",
  "bot-flood": "attack",
  scanner: "attack",
  "password-guessing": "attack",
  quiet: "normal",
  "ssh-guessing": "attack",
  "ssh-intruder": "attack",
};

const waveFields = {
  /** Random per traffic run, so wave IDs from different runs never collide. */
  run_id: identifierSchema,
  wave_id: identifierSchema,
  pattern: z.enum(TRUTH_PATTERNS),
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
