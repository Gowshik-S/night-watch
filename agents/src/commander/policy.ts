import {
  isBlocking,
  type Analysis,
  type CommanderAction,
  type LimitKind,
  type Proposal,
} from "@night-watch/shared";
import type { PolicyThresholds } from "../config/thresholds.js";
import type { Trigger } from "../sentinel/detect.js";
import type { IncidentSignals } from "../sentinel/signals.js";
import { isSshSubject } from "../sentinel/ssh.js";
import { applySshPolicy, type SshPolicyContext, type SshPolicyRule } from "./ssh-policy.js";
import { chooseTargets, type TargetIncident } from "./targets.js";

/** The plain-code rules that can change the Commander's proposal. */
export const POLICY_RULES = {
  decoy_allows_trap: "decoy pages were hit or the fake decoy key was used, so a trap is allowed",
  decoy_needs_more_evidence:
    "no visitor has enough decoy touches of their own (one touch needs a confident attack verdict), so no one is trapped",
  decoy_key_rotates: "the fake decoy key was used, so it is replaced with a new one",
  unclear_never_blocks: "an unclear verdict never blocks anyone",
  real_rush_never_blocks: "a real rush is never blocked",
  low_confidence_never_blocks: "confidence too low to block",
  shared_browsing_never_trapped: "a shared address with normal browsing is never trapped",
  no_real_weakness:
    "a fix needs a real weak spot (password guessing, or a flood on an endpoint without its own limit)",
  decoy_visitors_only: "only the visitors with enough decoy touches of their own are trapped",
  no_decoy_visitors:
    "no visitor touched a decoy page or the decoy key, so a trap becomes a slow_down",
  journey_visitors_spared: "visitors on a normal shop journey are never limited",
  no_suspect_visitors:
    "every visitor behind the address is on a normal shop journey, so only watch",
  fix_with_slow_down: "the attacker is slowed down while the fix is made",
  duration_clamped: "duration kept within the configured limits",
  shared_browsing_brief_slow: "visitors behind a shared, browsing address are only slowed briefly",
  block_only_for_ssh:
    "block is only for the decoy SSH server, so a web visitor is slowed down instead",
} as const;
export type PolicyRule = keyof typeof POLICY_RULES;

export type Weakness = "password_guessing" | "unlimited_endpoint_flood";

export interface FixRequest {
  readonly weakness: Weakness;
  readonly endpoint: string | null;
}

export interface FinalDecision {
  readonly action: CommanderAction;
  /** How long the limit lasts: for slow_down and trap, and for a fix request's slow_down. */
  readonly durationSeconds: number;
  /** The rules that applied, in the order they did. Empty when the proposal stood as it was. */
  readonly rules: (PolicyRule | SshPolicyRule)[];
  readonly reason: string;
  /** Who the action applies to (see `chooseTargets`). */
  readonly targets: string[];
  /** Set for `request_fix`: what phase 6's Fixer should look at. */
  readonly fix?: FixRequest;
}

export interface PolicyIncident extends TargetIncident {
  readonly signals: IncidentSignals;
  /** The address an SSH incident is about (see sentinel/ssh.ts); also set for web incidents. */
  readonly address?: string;
  readonly triggers?: readonly Trigger[];
}

type SignalsOf = Pick<PolicyIncident, "subjectKind" | "signals">;

/** A shared address (two or more visitors) where most visitors are on normal shop journeys. */
export function isSharedBrowsing(incident: SignalsOf, policy: PolicyThresholds): boolean {
  return (
    incident.subjectKind === "address" &&
    incident.signals.visitors >= 2 &&
    incident.signals.browse_share >= policy.sharedBrowseShare
  );
}

/** The weak spot a fix could address, or undefined when there is none. */
export function weaknessFor(
  incident: SignalsOf,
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

/** Decoy touches: decoy page hits plus uses of the fake decoy key. */
function touches(counts: { readonly decoy_hits: number; readonly decoy_key_uses: number }): number {
  return counts.decoy_hits + counts.decoy_key_uses;
}

/** Each visitor the incident covers, with that visitor's own decoy touches. */
function visitorTouches(incident: PolicyIncident): { id: string; touches: number }[] {
  if (incident.subjectKind === "visitor")
    return [{ id: incident.subject, touches: touches(incident.signals) }];
  return incident.visitorProfiles.map((p) => ({ id: p.id, touches: touches(p) }));
}

/**
 * The visitors whose own decoy evidence allows a trap, busiest first. Pure. Never for a real rush
 * or a shared, browsing address; otherwise each visitor needs decoy touches of their own: at least
 * `decoyTrapMinHits`, or one with a confident attack verdict. Touches are never pooled across the
 * visitors behind one address, and a visitor with none is never trapped, however sure the verdict.
 */
export function trapEligibleVisitors(
  incident: PolicyIncident,
  analysis: Analysis,
  policy: PolicyThresholds,
): string[] {
  if (analysis.verdict === "real_rush" || isSharedBrowsing(incident, policy)) return [];
  const confident =
    analysis.verdict === "attack" && analysis.confidence >= policy.decoyTrapMinConfidence;
  return visitorTouches(incident)
    .filter((v) => v.touches >= policy.decoyTrapMinHits || (v.touches > 0 && confident))
    .map((v) => v.id);
}

/** Whether any visitor of the incident touched a decoy at all (pooled numbers do not count). */
function anyTouched(incident: PolicyIncident): boolean {
  return visitorTouches(incident).some((v) => v.touches > 0);
}

/** Applies the safety rules that keep people from being blocked. */
function downgrade(
  action: CommanderAction,
  incident: SignalsOf,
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
  return action;
}

function durationFor(
  limit: LimitKind | undefined,
  action: CommanderAction,
  proposed: number,
  incident: SignalsOf,
  policy: PolicyThresholds,
  rules: PolicyRule[],
): number {
  if (limit === undefined) return 0;
  const wanted = action === "request_fix" && proposed === 0 ? policy.fixSlowDownSeconds : proposed;
  let duration = Math.min(Math.max(wanted, policy.minDurationSeconds), policy.maxDurationSeconds);
  if (duration !== wanted) rules.push("duration_clamped");
  if (isSharedBrowsing(incident, policy) && duration > policy.sharedMaxSlowSeconds) {
    duration = policy.sharedMaxSlowSeconds;
    rules.push("shared_browsing_brief_slow");
  }
  return duration;
}

function limitWanted(action: CommanderAction): LimitKind | undefined {
  if (action === "slow_down" || action === "trap") return action;
  return action === "request_fix" ? "slow_down" : undefined;
}

/**
 * Decides the final action and its targets from the Commander's proposal. Pure plain code that
 * overrides the AI:
 * - `trap` only ever lands on visitors with decoy touches of their own (decoy page hits plus decoy
 *   key uses, counted per visitor, never pooled per address): at least `decoyTrapMinHits` of them,
 *   or one with a confident attack verdict (`trapEligibleVisitors`); such evidence allows a trap
 *   even on an unclear verdict, never for a real rush or a shared, browsing address; a trap with no
 *   such visitor becomes a slow_down (or less); an address is never trapped as a whole;
 * - a visitor's decoy key use also replaces the key (`decoy_key_rotates`);
 * - `unclear` never blocks (becomes `watch`, or `escalate` instead of a fix);
 * - a real rush is never blocked, and nothing is blocked below the confidence threshold;
 * - a shared address whose visitors are browsing is never trapped and only briefly slowed, and
 *   visitors on a normal journey are never limited (with nobody else to limit: `watch`);
 * - `request_fix` needs a real weak spot, otherwise it becomes `escalate`; a fix request also slows
 *   the attacker down until the fix lands;
 * - durations are clamped to the configured minimum and maximum.
 */
export function applyPolicy(
  incident: PolicyIncident,
  analysis: Analysis,
  proposal: Proposal,
  policy: PolicyThresholds,
  ssh?: SshPolicyContext,
): FinalDecision {
  // An incident at the decoy SSH server has its own rules (commander/ssh-policy.ts).
  // Never through the web rules: those would send it to the demo shop as a limit.
  if (isSshSubject(incident.subject)) {
    if (ssh === undefined || incident.address === undefined)
      throw new Error("an SSH incident needs its address and the SSH policy context");
    return applySshPolicy(
      { address: incident.address, triggers: incident.triggers ?? [] },
      analysis,
      proposal,
      ssh,
    );
  }
  const rules: PolicyRule[] = [];
  let action: CommanderAction = proposal.action;
  if (action === "block") {
    rules.push("block_only_for_ssh");
    action = "slow_down";
  }
  const trapVisitors = action === "trap" ? trapEligibleVisitors(incident, analysis, policy) : [];
  if (trapVisitors.length > 0) rules.push("decoy_allows_trap");
  else {
    const evidenceShort =
      action === "trap" &&
      analysis.verdict !== "real_rush" &&
      !isSharedBrowsing(incident, policy) &&
      anyTouched(incident);
    if (evidenceShort) rules.push("decoy_needs_more_evidence");
    action = downgrade(action, incident, analysis, policy, rules);
    // A trap needs a visitor with decoy evidence of their own; a confident verdict alone is not one.
    if (action === "trap") {
      if (!evidenceShort) rules.push("no_decoy_visitors");
      action = "slow_down";
    }
  }
  // Replacing the key limits no one, so it does not depend on the verdict.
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
  const choice = chooseTargets(incident, limitWanted(action), policy.maxTargets, trapVisitors);
  rules.push(...choice.rules);
  if (isBlocking(action)) action = choice.limit ?? "watch";
  else if (action === "request_fix" && choice.limit !== undefined) rules.push("fix_with_slow_down");
  const durationSeconds = durationFor(
    choice.limit,
    action,
    proposal.duration_seconds,
    incident,
    policy,
    rules,
  );
  const changed = rules.filter(
    (rule) => rule !== "decoy_allows_trap" && rule !== "decoy_key_rotates",
  );
  const lead =
    action === proposal.action ? "Policy" : `Policy changed ${proposal.action} to ${action}`;
  const reason =
    changed.length === 0
      ? proposal.reason
      : `${proposal.reason} ${lead}: ${changed.map((r) => POLICY_RULES[r]).join("; ")}.`;
  return {
    action,
    durationSeconds,
    rules,
    reason,
    targets: choice.targets,
    ...(fix === undefined ? {} : { fix }),
  };
}
