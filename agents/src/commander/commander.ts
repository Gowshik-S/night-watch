import { agent, structuredOutput, type OmegaAgent } from "@future-agi/omega-core";
import {
  COMMANDER_ACTIONS,
  proposalSchema,
  type Analysis,
  type Proposal,
} from "@night-watch/shared";
import type { PolicyThresholds } from "../config/thresholds.js";
import { modelSignals, type AnalystIncident } from "../analyst/analyst.js";
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from "../models/untrusted.js";

export const COMMANDER_ID = "commander";

export const COMMANDER_INSTRUCTIONS = `You are the Commander on Night Watch. You get one incident's numbers and the
Analyst's verdict, and pick exactly ONE action:
- watch: do nothing yet and look again soon.
- slow_down: a temporary rate limit on the visitor(s); it expires on its own.
- trap: send the visitor to a fake admin app; it expires on its own. Only for scanners hitting decoy pages.
- request_fix: ask for a code fix; only when the attack shows a real weak spot (password guessing, or a
  flood on an endpoint with no limit of its own).
- escalate: leave it for the human in the morning report.
- block: block the address at the decoy SSH server (and end its sessions); it expires on its own. Only for
  incidents from the decoy SSH server (subject ssh_address).

Plain-code rules check your choice afterwards: an unclear verdict never blocks anyone, a real rush is
never blocked, shared addresses with normal browsing are never trapped, and the SSH rules fix how long a
block lasts and never block an allowlisted address. Pick the mildest action that
protects the shop. duration_seconds is how long a slow_down or trap lasts (0 for other actions). reason:
one or two plain sentences for a morning report.

${UNTRUSTED_DATA_RULE}`;

/** The Commander: an Omega agent with no tools whose answer must match the proposal schema. */
export function commanderAgent(modelId: string): OmegaAgent {
  return agent({
    id: COMMANDER_ID,
    name: "Commander",
    instructions: COMMANDER_INSTRUCTIONS,
    model: modelId,
    tools: [],
    output: structuredOutput(proposalSchema, {
      description: "The one action to take for the incident.",
    }),
  });
}

/**
 * The Commander's input: numbers, the verdict and the allowed durations, as compact JSON inside an
 * untrusted data block (the verdict's evidence came from a model that saw attacker data too).
 */
export function commanderInput(
  incident: AnalystIncident,
  analysis: Analysis,
  policy: PolicyThresholds,
): string {
  return wrapUntrusted("Pick one action for this incident.", {
    subject: incident.signals.ssh === undefined ? incident.subjectKind : "ssh_address",
    flagged_for: incident.triggers,
    signals: modelSignals(incident.signals),
    analysis,
    allowed_actions: COMMANDER_ACTIONS,
    duration_seconds: { min: policy.minDurationSeconds, max: policy.maxDurationSeconds },
  });
}

/** A deterministic proposal from the verdict, used whenever the model can't be. */
export function ruleBasedProposal(
  analysis: Analysis,
  policy: PolicyThresholds,
  ssh = false,
): Proposal {
  const brief = policy.minDurationSeconds;
  if (ssh && analysis.verdict === "attack" && analysis.attack_type !== "scan")
    return {
      action: "block",
      duration_seconds: policy.maxDurationSeconds,
      reason: "Rules: an attack on the decoy SSH server; block the address for a while.",
    };
  if (analysis.verdict === "real_rush")
    return {
      action: "watch",
      duration_seconds: 0,
      reason: "Rules: a real rush of customers; let it through and keep watching.",
    };
  if (analysis.verdict === "unclear")
    return {
      action: "watch",
      duration_seconds: 0,
      reason: "Rules: the verdict is unclear, so only watch.",
    };
  switch (analysis.attack_type) {
    case "scan":
      return {
        action: "trap",
        duration_seconds: Math.min(policy.maxDurationSeconds, brief * 10),
        reason: "Rules: a scanner probing decoy pages; send it to the trap for a while.",
      };
    case "flood":
    case "password_guessing":
      return {
        action: "slow_down",
        duration_seconds: Math.min(policy.maxDurationSeconds, brief * 5),
        reason: `Rules: a ${analysis.attack_type.replace("_", " ")} attack; slow the source down for a while.`,
      };
    default:
      return {
        action: "escalate",
        duration_seconds: 0,
        reason: "Rules: an attack of an unknown kind; leave it for the morning report.",
      };
  }
}
