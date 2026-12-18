import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * Every tuning number for Sentinel, the Commander policy and the Responder, in one place.
 * Expect to tune these after the practice night (docs/03-phase-core-agents.md). Times are in
 * milliseconds unless the name says seconds.
 */
const sentinelSchema = z.strictObject({
  /** Size of one traffic_windows bucket. */
  bucketMs: z.int().min(100).max(60_000),
  /** Length of the sliding window the signals are computed over. */
  windowMs: z.int().min(1_000).max(600_000),
  /** Requests per second (not counting already-limited ones) that make one visitor suspicious. */
  visitorRps: z.number().positive(),
  /** Requests per second from one shared address that make it worth a look. */
  addressRps: z.number().positive(),
  /** Distinct visitors behind one address that make it worth a look. */
  addressVisitors: z.int().min(2),
  /** Failed logins from one visitor or address in the window. */
  failedLogins: z.int().min(1),
  /** Decoy paths hit (any hit is suspicious). */
  decoyHits: z.int().min(1),
  /** Error responses (such as 404s from probing) in the window, together with errorRatio. */
  errors: z.int().min(1),
  errorRatio: z.number().min(0).max(1),
  /** Paths nobody legitimate asks for. Phase 5 adds more. */
  decoyPaths: z.array(z.string().startsWith("/")).min(1),
  /** A visitor whose requests cover at least this many journey stages looks like a person browsing. */
  journeyMinStages: z.int().min(1).max(4),
  /** ...and who made at most this many requests in the window. */
  journeyMaxRequests: z.int().min(1),
  /** An open incident with no new evidence for this long (log time) is closed. */
  closeAfterMs: z.int().min(1_000),
  /** A watched incident is analysed again at most this often, and only with new evidence. */
  reanalyseAfterMs: z.int().min(0),
  /** How many visitor IDs an address incident keeps (the busiest ones). */
  maxVisitorIds: z.int().min(1).max(500),
  /** traffic_windows buckets older than this (log time) are deleted. Events are kept all night. */
  windowRetentionMs: z.int().min(1_000),
});

const policySchema = z.strictObject({
  /** Below this Analyst confidence nothing is ever blocked. */
  minConfidenceToBlock: z.number().min(0).max(1),
  /** Share of visitors on journeys from which an address counts as "shared, browsing". */
  sharedBrowseShare: z.number().min(0).max(1),
  /** The longest a visitor behind such an address may be slowed. */
  sharedMaxSlowSeconds: z.int().min(1),
  minDurationSeconds: z.int().min(1),
  maxDurationSeconds: z
    .int()
    .min(1)
    .max(24 * 60 * 60),
  /** Endpoints that already have their own rate limit; a flood there is not a code weakness. */
  endpointsWithOwnLimit: z.array(z.string().startsWith("/")),
  /** At most this many visitors are limited for one address incident. */
  maxTargets: z.int().min(1).max(500),
  /** Decoy hits that allow a trap on their own, whatever the Analyst's confidence. */
  decoyTrapMinHits: z.int().min(1),
  /** With fewer decoy hits, the Analyst's confidence in an attack needed for a trap. */
  decoyTrapMinConfidence: z.number().min(0).max(1),
  /** How long a fix request slows the attacker when the Commander gave no duration. */
  fixSlowDownSeconds: z.int().min(1),
});

export const thresholdsSchema = z
  .strictObject({ sentinel: sentinelSchema, policy: policySchema })
  .refine((t) => t.sentinel.windowMs >= t.sentinel.bucketMs, {
    message: "sentinel.windowMs must be at least sentinel.bucketMs",
  })
  .refine((t) => t.sentinel.windowRetentionMs >= t.sentinel.windowMs, {
    message: "sentinel.windowRetentionMs must be at least sentinel.windowMs",
  })
  .refine((t) => t.policy.maxDurationSeconds >= t.policy.minDurationSeconds, {
    message: "policy.maxDurationSeconds must be at least policy.minDurationSeconds",
  });

export type Thresholds = z.infer<typeof thresholdsSchema>;
export type SentinelThresholds = Thresholds["sentinel"];
export type PolicyThresholds = Thresholds["policy"];

export const DEFAULT_THRESHOLDS: Thresholds = thresholdsSchema.parse({
  sentinel: {
    bucketMs: 1_000,
    windowMs: 10_000,
    visitorRps: 3,
    addressRps: 5,
    addressVisitors: 10,
    failedLogins: 5,
    decoyHits: 1,
    errors: 10,
    errorRatio: 0.5,
    decoyPaths: [
      "/.env",
      "/config.json",
      "/.git/config",
      "/.aws/credentials",
      "/wp-admin",
      "/wp-login.php",
      "/phpmyadmin",
      "/backup.sql",
      "/db.sql.gz",
      "/config.php.bak",
      "/server-status",
    ],
    journeyMinStages: 2,
    journeyMaxRequests: 30,
    closeAfterMs: 120_000,
    reanalyseAfterMs: 60_000,
    maxVisitorIds: 50,
    windowRetentionMs: 6 * 60 * 60 * 1000,
  },
  policy: {
    minConfidenceToBlock: 0.7,
    sharedBrowseShare: 0.6,
    sharedMaxSlowSeconds: 120,
    minDurationSeconds: 60,
    maxDurationSeconds: 3_600,
    endpointsWithOwnLimit: [],
    maxTargets: 50,
    decoyTrapMinHits: 2,
    decoyTrapMinConfidence: 0.8,
    fixSlowDownSeconds: 300,
  },
});

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : DeepPartial<T[K]>;
};
export type ThresholdOverrides = DeepPartial<Thresholds>;

/** The defaults with some values replaced, validated again. */
export function withThresholds(overrides: ThresholdOverrides = {}): Thresholds {
  return thresholdsSchema.parse({
    sentinel: { ...DEFAULT_THRESHOLDS.sentinel, ...overrides.sentinel },
    policy: { ...DEFAULT_THRESHOLDS.policy, ...overrides.policy },
  });
}

/** Loads overrides from a JSON file (`NW_THRESHOLDS_FILE`), or the defaults when there is none. */
export function loadThresholds(file: string | undefined): Thresholds {
  if (file === undefined || file.trim() === "") return DEFAULT_THRESHOLDS;
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  const overrides = z
    .strictObject({
      sentinel: z.record(z.string(), z.unknown()).optional(),
      policy: z.record(z.string(), z.unknown()).optional(),
    })
    .parse(raw);
  return thresholdsSchema.parse({
    sentinel: { ...DEFAULT_THRESHOLDS.sentinel, ...overrides.sentinel },
    policy: { ...DEFAULT_THRESHOLDS.policy, ...overrides.policy },
  });
}
