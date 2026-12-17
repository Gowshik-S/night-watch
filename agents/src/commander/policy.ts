import {
  isBlocking,
  type Analysis,
  type CommanderAction,
  type Proposal,
} from "@night-watch/shared";
import type { PolicyThresholds } from "../config/thresholds.js";
import type { SubjectKind } from "../sentinel/aggregate.js";
import type { IncidentSignals } from "../sentinel/signals.js";

/** The plain-code rules that can change the Commander's proposal. */
export const POLICY_RULES = {
  decoy_allows_trap: "a decoy page was hit, so a trap is allowed",
  decoy_key_rotates: "the fake decoy key was used, so it is replaced with a new one",
  address_never_trapped:
    "a shared address is never trapped as a whole; only the visitor who touched a decoy is",
  unclear_never_blocks: "an unclear verdict never blocks anyone",
  real_rush_never_blocks: "a real rush is never blocked",
  low_confidence_never_blocks: "confidence too low to block",
  shared_browsing_never_trapped: "a shared address with normal browsing is never trapped",
  shared_browsing_brief_slow: "visitors behind a shared, browsing address are only slowed briefly",
  no_real_weakness:
    "a fix needs a real weak spot (password guessing, or a flood on an endpoint without its own limit)",
  duration_clamped: "duration kept within the configured limits",
} as const;
export type PolicyRule = keyof typeof POLICY_RULES;

export type Weakness = "password_guessing" | "unlimited_endpoint_flood";

export interface FixRequest {
  readonly weakness: Weakness;
  readonly endpoint: string | null;
}

export interface FinalDecision {
  readonly action: CommanderAction;
  readonly durationSeconds: number;
  /** The rules that applied, in the order they did. Empty when the proposal stood as it was. */
  readonly rules: PolicyRule[];
  readonly reason: string;
  /** Set for `request_fix`: what phase 6's Fixer should look at. */
  readonly fix?: FixRequest;
}

export interface PolicyIncident {
  readonly subjectKind: SubjectKind;
  readonly signals: IncidentSignals;
}

/** A shared address (two or more visitors) where most visitors are on normal shop journeys. */
export function isSharedBrowsing(incident: PolicyIncident, policy: PolicyThresholds): boolean {
  return (
    incident.subjectKind === "address" &&
    incident.signals.visitors >= 2 &&
    incident.signals.browse_share >= policy.sharedBrowseShare
  );
}

/** The weak spot a fix could address, or undefined when there is none. */
export function weaknessFor(
  incident: PolicyIncident,
  analysis: Analysis,
  policy: PolicyThresholds,
): FixRequest | undefined {
  if (analysis.verdict !== "attack" || analysis.confidence < policy.minConfidenceToBlock)
    return undefined;
  const endpoint = incident.signals.top_path;
  if (analysis.attack_type === "password_guessing")
    return { weakness: "password_guessing", endpoint };
  if (
    analysis.attack_type === "flood" &&
    endpoint !== null &&
    !policy.endpointsWithOwnLimit.includes(endpoint)
  )
    return { weakness: "unlimited_endpoint_flood", endpoint };
  return undefined;
}

/** Applies the safety rules that keep people from being blocked (unless a decoy says otherwise). */
function downgrade(
  action: CommanderAction,
  incident: PolicyIncident,
  analysis: Analysis,
  policy: PolicyThresholds,
  rules: PolicyRule[],
): CommanderAction {
  if (analysis.verdict === "unclear") {
    if (isBlocking(action)) {
      rules.push("unclear_never_blocks");
      return "watch";
    }
    if (action === "request_fix") {
      rules.push("unclear_never_blocks");
      return "escalate";
    }
  }
  if (analysis.verdict === "real_rush" && isBlocking(action)) {
    rules.push("real_rush_never_blocks");
    return "watch";
  }
  if (isBlocking(action) && analysis.confidence < policy.minConfidenceToBlock) {
    rules.push("low_confidence_never_blocks");
    return "watch";
  }
  if (action === "trap" && isSharedBrowsing(incident, policy)) {
    rules.push("shared_browsing_never_trapped");
    return "slow_down";
  }
  if (action === "trap" && incident.subjectKind === "address") {
    rules.push("address_never_trapped");
    return "watch";
  }
  return action;
}

function durationFor(
  action: CommanderAction,
  proposed: number,
  incident: PolicyIncident,
  policy: PolicyThresholds,
  rules: PolicyRule[],
): number {
  if (!isBlocking(action)) return 0;
  let duration = Math.min(Math.max(proposed, policy.minDurationSeconds), policy.maxDurationSeconds);
  if (duration !== proposed) rules.push("duration_clamped");
  if (isSharedBrowsing(incident, policy) && duration > policy.sharedMaxSlowSeconds) {
    duration = policy.sharedMaxSlowSeconds;
    rules.push("shared_browsing_brief_slow");
  }
  return duration;
}

/**
 * Decides the final action from the Commander's proposal. Pure plain code that overrides the AI:
 * - a decoy hit or decoy key use always allows `trap` for that visitor, and a decoy key use also
 *   replaces the key (`decoy_key_rotates`); an address is never trapped as a whole;
 * - `unclear` never blocks (becomes `watch`, or `escalate` instead of a fix);
 * - a real rush is never blocked, and nothing is blocked below the confidence threshold;
 * - a shared address whose visitors are browsing is never trapped and only briefly slowed;
 * - `request_fix` needs a real weak spot, otherwise it becomes `escalate`;
 * - durations are clamped to the configured minimum and maximum.
 */
export function applyPolicy(
  incident: PolicyIncident,
  analysis: Analysis,
  proposal: Proposal,
  policy: PolicyThresholds,
): FinalDecision {
  const rules: PolicyRule[] = [];
  let action: CommanderAction = proposal.action;
  // Phase 5: a decoy only ever counts for the visitor who touched it, never a whole address.
  const touchedDecoy =
    incident.subjectKind === "visitor" &&
    (incident.signals.decoy_hits > 0 || incident.signals.decoy_key_uses > 0);
  if (action === "trap" && touchedDecoy) rules.push("decoy_allows_trap");
  else action = downgrade(action, incident, analysis, policy, rules);
  if (incident.subjectKind === "visitor" && incident.signals.decoy_key_uses > 0)
    rules.push("decoy_key_rotates");

  let fix: FixRequest | undefined;
  if (action === "request_fix") {
    fix = weaknessFor(incident, analysis, policy);
    if (fix === undefined) {
      rules.push("no_real_weakness");
      action = "escalate";
    }
  }
  const durationSeconds = durationFor(action, proposal.duration_seconds, incident, policy, rules);
  const changed = rules.filter(
    (rule) => rule !== "decoy_allows_trap" && rule !== "decoy_key_rotates",
  );
  const lead =
    action === proposal.action ? "Policy" : `Policy changed ${proposal.action} to ${action}`;
  const reason =
    changed.length === 0
      ? proposal.reason
      : `${proposal.reason} ${lead}: ${changed.map((r) => POLICY_RULES[r]).join("; ")}.`;
  return { action, durationSeconds, rules, reason, ...(fix === undefined ? {} : { fix }) };
}
