import { z } from "zod";
import type { SentinelThresholds } from "../config/thresholds.js";
import { OTHER_PATHS, type SubjectKind, type WindowCounts } from "./aggregate.js";

export const USER_AGENT_MIXES = ["browser", "script", "unknown", "mixed"] as const;

/** Longest username or command an SSH incident keeps. */
export const SSH_SIGNAL_TEXT_MAX = 200;

/**
 * The numbers an incident holds: what Sentinel saw for one subject over the sliding window. The
 * same shape for a visitor (visitors = 1) and an address. Never raw log lines.
 */
export const incidentSignalsSchema = z.strictObject({
  window_seconds: z.number().positive(),
  requests: z.int().nonnegative(),
  limited: z.int().nonnegative(),
  rps: z.number().nonnegative(),
  errors: z.int().nonnegative(),
  error_ratio: z.number().min(0).max(1),
  login_attempts: z.int().nonnegative(),
  failed_logins: z.int().nonnegative(),
  decoy_hits: z.int().nonnegative(),
  /** Phase 5: requests carrying a decoy key (0 for incidents recorded before phase 5). */
  decoy_key_uses: z.int().nonnegative().default(0),
  visitors: z.int().min(1),
  journey_visitors: z.int().nonnegative(),
  browse_share: z.number().min(0).max(1),
  top_visitor_share: z.number().min(0).max(1),
  journey_stages: z.int().min(0).max(4),
  path_mix: z.strictObject({
    browse: z.int().nonnegative(),
    account: z.int().nonnegative(),
    upload: z.int().nonnegative(),
    order: z.int().nonnegative(),
    decoy: z.int().nonnegative(),
    other: z.int().nonnegative(),
  }),
  top_path: z.string().nullable(),
  top_path_share: z.number().min(0).max(1),
  distinct_paths: z.int().nonnegative(),
  req_bytes: z.int().nonnegative(),
  res_bytes: z.int().nonnegative(),
  avg_duration_ms: z.number().nonnegative(),
  max_duration_ms: z.number().nonnegative(),
  user_agent: z.enum(USER_AGENT_MIXES),
  /** The SSH watch: what one address did at the decoy SSH server (the web numbers are then 0). */
  ssh: z
    .strictObject({
      failed_logins: z.int().nonnegative(),
      logins: z.int().nonnegative(),
      sessions_without_login: z.int().nonnegative(),
      /** Attacker-typed: sanitised, short, never instructions (see sentinel/ssh.ts). */
      usernames: z.array(z.string().max(SSH_SIGNAL_TEXT_MAX)).max(50),
      commands: z.array(z.string().max(SSH_SIGNAL_TEXT_MAX)).max(50),
      command_count: z.int().nonnegative(),
      /** Distinct passwords tried (from their salted hashes; never the passwords). */
      distinct_passwords: z.int().nonnegative(),
    })
    .optional(),
});
export type IncidentSignals = z.infer<typeof incidentSignalsSchema>;

/**
 * One visitor's numbers behind a subject, kept with the incident (never sent to a model) so a
 * decision can pick whom to limit: never visitors on a normal journey, and for a trap only those
 * that hit decoy pages.
 */
export const visitorProfileSchema = z.strictObject({
  id: z.string(),
  requests: z.int().nonnegative(),
  journey: z.boolean(),
  decoy_hits: z.int().nonnegative(),
  /** Phase 5: requests carrying a decoy key (0 for profiles stored before phase 5). */
  decoy_key_uses: z.int().nonnegative().default(0),
});
export type VisitorProfile = z.infer<typeof visitorProfileSchema>;

const round2 = (n: number): number => Math.round(n * 100) / 100;
const share = (part: number, whole: number): number => (whole > 0 ? round2(part / whole) : 0);

/** How many of the four journey stages (shops, account, upload, order) the counts cover. */
export function journeyStages(
  counts: Pick<WindowCounts, "browse" | "account" | "uploads" | "orders">,
): number {
  return [counts.browse, counts.account, counts.uploads, counts.orders].filter((n) => n > 0).length;
}

/**
 * Whether one visitor's requests look like a person using the shop: several stages of the
 * shops -> login -> upload -> order journey, at a human number of requests, and no decoys.
 */
export function looksLikeJourney(counts: WindowCounts, thresholds: SentinelThresholds): boolean {
  return (
    journeyStages(counts) >= thresholds.journeyMinStages &&
    counts.requests <= thresholds.journeyMaxRequests &&
    counts.decoyHits === 0 &&
    counts.decoyKeyUses === 0
  );
}

/** The user-agent class of at least 80% of the requests, or `mixed`. */
export function userAgentMix(
  counts: Pick<WindowCounts, "uaBrowser" | "uaScript" | "uaUnknown">,
): IncidentSignals["user_agent"] {
  const total = counts.uaBrowser + counts.uaScript + counts.uaUnknown;
  if (total === 0) return "unknown";
  if (counts.uaBrowser / total >= 0.8) return "browser";
  if (counts.uaScript / total >= 0.8) return "script";
  if (counts.uaUnknown / total >= 0.8) return "unknown";
  return "mixed";
}

function topPath(pathCounts: Readonly<Record<string, number>>): [string | null, number] {
  let best: [string | null, number] = [null, 0];
  for (const [path, n] of Object.entries(pathCounts)) {
    if (path === OTHER_PATHS) continue;
    if (n > best[1] || (n === best[1] && best[0] !== null && path < best[0])) best = [path, n];
  }
  return best;
}

/** Per-visitor profiles, busiest first (requests including limited ones), at most `max`. Pure. */
export function visitorProfiles(
  perVisitor: ReadonlyMap<string, WindowCounts>,
  thresholds: SentinelThresholds,
  max: number,
): VisitorProfile[] {
  return [...perVisitor.entries()]
    .map(([id, counts]) => ({
      id,
      requests: counts.requests + counts.limited,
      journey: looksLikeJourney(counts, thresholds),
      decoy_hits: counts.decoyHits,
      decoy_key_uses: counts.decoyKeyUses,
    }))
    .sort((a, b) => b.requests - a.requests || a.id.localeCompare(b.id))
    .slice(0, max);
}

/**
 * Computes a subject's signals from its summed counts and its visitors' summed counts (for a
 * visitor, a map holding just that visitor). Pure.
 */
export function computeSignals(
  kind: SubjectKind,
  totals: WindowCounts,
  perVisitor: ReadonlyMap<string, WindowCounts>,
  thresholds: SentinelThresholds,
): IncidentSignals {
  const windowSeconds = thresholds.windowMs / 1000;
  const visitors = [...perVisitor.values()];
  const journeyVisitors = visitors.filter((v) => looksLikeJourney(v, thresholds)).length;
  const busiest = visitors.reduce((max, v) => Math.max(max, v.requests), 0);
  const [path, pathHits] = topPath(totals.pathCounts);
  const distinctPaths = Object.keys(totals.pathCounts).filter((p) => p !== OTHER_PATHS).length;
  return {
    window_seconds: windowSeconds,
    requests: totals.requests,
    limited: totals.limited,
    rps: round2(totals.requests / windowSeconds),
    errors: totals.errors,
    error_ratio: share(totals.errors, totals.requests),
    login_attempts: totals.loginAttempts,
    failed_logins: totals.failedLogins,
    decoy_hits: totals.decoyHits,
    decoy_key_uses: totals.decoyKeyUses,
    visitors: Math.max(1, visitors.length),
    journey_visitors: journeyVisitors,
    browse_share: share(journeyVisitors, Math.max(1, visitors.length)),
    top_visitor_share: kind === "visitor" ? 1 : share(busiest, totals.requests),
    journey_stages: journeyStages(totals),
    path_mix: {
      browse: totals.browse,
      account: totals.account,
      upload: totals.uploads,
      order: totals.orders,
      decoy: totals.decoyHits,
      other: totals.other,
    },
    top_path: path,
    top_path_share: share(pathHits, totals.requests),
    distinct_paths: distinctPaths,
    req_bytes: totals.reqBytes,
    res_bytes: totals.resBytes,
    avg_duration_ms: totals.requests > 0 ? round2(totals.durationMs / totals.requests) : 0,
    max_duration_ms: round2(totals.maxDurationMs),
    user_agent: userAgentMix(totals),
  };
}
