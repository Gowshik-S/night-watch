import type { SentinelThresholds } from "../config/thresholds.js";
import type { SubjectKind } from "./aggregate.js";
import type { IncidentSignals } from "./signals.js";

export const TRIGGERS = [
  "high_rate",
  "busy_address",
  "many_visitors",
  "failed_logins",
  "decoy_hits",
  "many_errors",
  "decoy_key_used",
  // The SSH watch: failed logins, a successful login, connections that never try to log in.
  "ssh_guessing",
  "ssh_intrusion",
  "ssh_scan",
] as const;
export type Trigger = (typeof TRIGGERS)[number];

/**
 * Which thresholds a subject's signals cross. Pure. An address is only judged as a shared address
 * (two or more visitors); its rate trigger is skipped when one visitor makes most of its traffic,
 * because that visitor's own incident covers it.
 */
export function detectTriggers(
  kind: SubjectKind,
  s: IncidentSignals,
  t: SentinelThresholds,
): Trigger[] {
  const triggers: Trigger[] = [];
  if (kind === "visitor") {
    if (s.rps >= t.visitorRps) triggers.push("high_rate");
  } else {
    if (s.visitors < 2) return [];
    if (s.rps >= t.addressRps && s.top_visitor_share < 0.5) triggers.push("busy_address");
    if (s.visitors >= t.addressVisitors) triggers.push("many_visitors");
  }
  if (s.failed_logins >= t.failedLogins) triggers.push("failed_logins");
  if (s.decoy_hits >= t.decoyHits) triggers.push("decoy_hits");
  if (s.errors >= t.errors && s.error_ratio >= t.errorRatio) triggers.push("many_errors");
  if (s.decoy_key_uses > 0) triggers.push("decoy_key_used");
  return triggers;
}

/** The union of two trigger lists, in the canonical order. */
export function mergeTriggers(a: readonly Trigger[], b: readonly Trigger[]): Trigger[] {
  const all = new Set([...a, ...b]);
  return TRIGGERS.filter((trigger) => all.has(trigger));
}
