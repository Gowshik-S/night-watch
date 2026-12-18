import type { CommanderAction, LimitKind } from "@night-watch/shared";
import type { SubjectKind } from "../sentinel/aggregate.js";
import type { VisitorProfile } from "../sentinel/signals.js";

/** What target selection needs to know about an incident. */
export interface TargetIncident {
  readonly subjectKind: SubjectKind;
  readonly subject: string;
  /** The busiest visitors first. */
  readonly visitorIds: readonly string[];
  /** Per-visitor numbers, busiest first; empty when the incident has none. */
  readonly visitorProfiles: readonly VisitorProfile[];
}

/**
 * The limit a final decision puts on its targets, or undefined when it limits no one. A fix request
 * with a duration comes with a slow_down, so asking for a fix never leaves the attacker unthrottled.
 */
export function limitKindOf(
  action: CommanderAction,
  durationSeconds: number,
): LimitKind | undefined {
  if (action === "slow_down" || action === "trap") return action;
  if (action === "request_fix" && durationSeconds > 0) return "slow_down";
  return undefined;
}

export type TargetRule =
  "decoy_visitors_only" | "no_decoy_visitors" | "journey_visitors_spared" | "no_suspect_visitors";

export interface TargetChoice {
  /** The limit to apply, or undefined when there is no one to limit. */
  readonly limit: LimitKind | undefined;
  /** The visitors to limit; the subject itself when nothing is limited. */
  readonly targets: string[];
  readonly rules: TargetRule[];
}

/**
 * Whom a limit applies to. Pure.
 * - A trap: only the visitors in `trapEligible` (those with enough decoy touches of their own, see
 *   `trapEligibleVisitors` in policy.ts), never an address's busiest visitors; when there are none,
 *   a slow_down instead (of the visitor, or of the address's suspects as below).
 * - Any other limit on a visitor incident: that visitor.
 * - A slow_down on an address: its busiest visitors that are not on a normal shop journey (all its
 *   busiest visitors when the incident has no per-visitor numbers).
 * - Nobody left to limit: no limit, and the subject as the only target.
 */
export function chooseTargets(
  incident: TargetIncident,
  wanted: LimitKind | undefined,
  maxTargets: number,
  trapEligible: readonly string[] = [],
): TargetChoice {
  const nobody = { limit: undefined, targets: [incident.subject] };
  if (wanted === undefined) return { ...nobody, rules: [] };
  const rules: TargetRule[] = [];
  if (wanted === "trap") {
    const known = new Set(
      incident.subjectKind === "visitor"
        ? [incident.subject]
        : [...incident.visitorIds, ...incident.visitorProfiles.map((p) => p.id)],
    );
    const decoy = trapEligible.filter((id) => known.has(id)).slice(0, maxTargets);
    if (decoy.length > 0)
      return incident.subjectKind === "visitor"
        ? { limit: "trap", targets: decoy, rules: [] }
        : { limit: "trap", targets: decoy, rules: ["decoy_visitors_only"] };
    rules.push("no_decoy_visitors");
  }
  if (incident.subjectKind === "visitor")
    return { limit: "slow_down", targets: [incident.subject], rules };
  const profiles = incident.visitorProfiles;
  const suspects =
    profiles.length === 0
      ? [...incident.visitorIds]
      : profiles.filter((p) => !p.journey).map((p) => p.id);
  if (profiles.length > 0 && suspects.length < profiles.length)
    rules.push("journey_visitors_spared");
  const targets = suspects.slice(0, maxTargets);
  if (targets.length === 0) {
    rules.push("no_suspect_visitors");
    return { ...nobody, rules };
  }
  return { limit: "slow_down", targets, rules };
}
