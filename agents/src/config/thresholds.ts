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
  /**
   * An incident whose numbers grew materially since its last decision (rate doubled, became a
   * clear-cut flood, a new attack signal) is decided again without waiting for `reanalyseAfterMs`,
   * but such early re-decisions happen at most this often (log time), so a long wave is not
   * re-decided on every tick.
   */
  escalationCooldownMs: z.int().min(0),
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
  /**
   * Requests per second from one visitor that, on few paths with no shop journey, make a clear-cut
   * flood: the rule-based confidence is then a floor the model's verdict can't go below. Default:
   * `CLEAR_CUT_FLOOD_FACTOR` (3) times `sentinel.visitorRps`.
   */
  clearCutFloodRps: z.number().positive(),
});

/** The SSH watch (docs/12-phase-ssh-watch.md): detection at the decoy and the blocks it leads to. */
const sshSchema = z.strictObject({
  /** Sliding window SSH activity per address is judged over. */
  windowMs: z
    .int()
    .min(10_000)
    .max(24 * 3_600_000),
  /** Failed logins from one address in the window that make an `ssh_guessing` incident. */
  guessingAttempts: z.int().min(1),
  /** Connections without any login attempt from one address in the window: an `ssh_scan`. */
  scanConnections: z.int().min(1),
  /** How long an intruder (anyone who got in) is blocked, and a guesser. */
  intrusionBlockSeconds: z.int().min(60),
  guessingBlockSeconds: z.int().min(60),
  /** A repeat offender's block is this many times longer per earlier block (up to the cap). */
  repeatFactor: z.number().min(1).max(10),
  /** How far back earlier blocks count, and the longest block ever (24 h at most: all expire). */
  repeatLookbackMs: z.int().min(60_000),
  maxBlockSeconds: z
    .int()
    .min(60)
    .max(24 * 60 * 60),
  /** This many intrusions (different addresses) within `lockdownWindowMs` start a lockdown. */
  lockdownIntrusions: z.int().min(1),
  lockdownWindowMs: z.int().min(10_000),
  lockdownSeconds: z
    .int()
    .min(60)
    .max(24 * 60 * 60),
  /** Most usernames and commands an incident keeps (and the models see). */
  maxUsernames: z.int().min(1).max(50),
  maxCommands: z.int().min(1).max(50),
  /** ssh_observations rows older than this (log time) are deleted. */
  retentionMs: z.int().min(3_600_000),
});

export const DEFAULT_SSH_THRESHOLDS: z.infer<typeof sshSchema> = sshSchema.parse({
  windowMs: 600_000,
  guessingAttempts: 10,
  scanConnections: 5,
  intrusionBlockSeconds: 3_600,
  guessingBlockSeconds: 1_800,
  repeatFactor: 2,
  repeatLookbackMs: 24 * 3_600_000,
  maxBlockSeconds: 6 * 3_600,
  lockdownIntrusions: 2,
  lockdownWindowMs: 600_000,
  lockdownSeconds: 600,
  maxUsernames: 10,
  maxCommands: 20,
  retentionMs: 24 * 3_600_000,
});

export const thresholdsSchema = z
  .strictObject({
    sentinel: sentinelSchema,
    policy: policySchema,
    ssh: sshSchema.default(DEFAULT_SSH_THRESHOLDS),
  })
  .refine((t) => t.sentinel.windowMs >= t.sentinel.bucketMs, {
    message: "sentinel.windowMs must be at least sentinel.bucketMs",
  })
  .refine((t) => t.sentinel.windowRetentionMs >= t.sentinel.windowMs, {
    message: "sentinel.windowRetentionMs must be at least sentinel.windowMs",
  })
  .refine((t) => t.policy.maxDurationSeconds >= t.policy.minDurationSeconds, {
    message: "policy.maxDurationSeconds must be at least policy.minDurationSeconds",
  })
  .refine((t) => t.policy.clearCutFloodRps >= t.sentinel.visitorRps, {
    message: "policy.clearCutFloodRps must be at least sentinel.visitorRps",
  });

export type Thresholds = z.infer<typeof thresholdsSchema>;
export type SentinelThresholds = Thresholds["sentinel"];
export type PolicyThresholds = Thresholds["policy"];
export type SshThresholds = Thresholds["ssh"];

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
      "/.git",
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
    escalationCooldownMs: 60_000,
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
    clearCutFloodRps: 9,
  },
  ssh: DEFAULT_SSH_THRESHOLDS,
});

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : DeepPartial<T[K]>;
};
export type ThresholdOverrides = DeepPartial<Thresholds>;

/** Unless set, a clear-cut flood is this many times `sentinel.visitorRps`. */
export const CLEAR_CUT_FLOOD_FACTOR = 3;

type Section = Readonly<Record<string, unknown>> | undefined;

/**
 * The defaults with some values replaced, validated. `policy.clearCutFloodRps` follows a replaced
 * `sentinel.visitorRps` (`CLEAR_CUT_FLOOD_FACTOR` times it) unless it is set too.
 */
function merged(sentinel: Section, policy: Section, ssh: Section): Thresholds {
  const s = { ...DEFAULT_THRESHOLDS.sentinel, ...sentinel };
  const visitorRps = typeof s.visitorRps === "number" ? s.visitorRps : Number.NaN;
  return thresholdsSchema.parse({
    sentinel: s,
    policy: {
      ...DEFAULT_THRESHOLDS.policy,
      clearCutFloodRps: CLEAR_CUT_FLOOD_FACTOR * visitorRps,
      ...policy,
    },
    ssh: { ...DEFAULT_THRESHOLDS.ssh, ...ssh },
  });
}

/** The defaults with some values replaced, validated again. */
export function withThresholds(overrides: ThresholdOverrides = {}): Thresholds {
  return merged(overrides.sentinel, overrides.policy, overrides.ssh);
}

/** Loads overrides from a JSON file (`NW_THRESHOLDS_FILE`), or the defaults when there is none. */
export function loadThresholds(file: string | undefined): Thresholds {
  if (file === undefined || file.trim() === "") return DEFAULT_THRESHOLDS;
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  const overrides = z
    .strictObject({
      sentinel: z.record(z.string(), z.unknown()).optional(),
      policy: z.record(z.string(), z.unknown()).optional(),
      ssh: z.record(z.string(), z.unknown()).optional(),
    })
    .parse(raw);
  return merged(overrides.sentinel, overrides.policy, overrides.ssh);
}
