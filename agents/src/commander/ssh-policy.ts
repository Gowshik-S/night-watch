import type { AddressRanges, Analysis, Proposal } from "@night-watch/shared";
import type { SshThresholds } from "../config/thresholds.js";
import type { Trigger } from "../sentinel/detect.js";

/** The target a lockdown decision adds beside the address: everyone. */
export const LOCKDOWN_TARGET = "*";

export const SSH_POLICY_RULES = {
  ssh_allowlisted: "the address is on the SSH allowlist, so it is never blocked",
  ssh_intrusion_blocks: "someone logged in to the decoy SSH server, so the address is blocked",
  ssh_guessing_blocks: "many failed logins at the decoy SSH server, so the address is blocked",
  ssh_scan_watched: "connections without a login attempt are only watched",
  ssh_repeat_offender: "the address was blocked before, so the block is longer",
  ssh_block_capped: "the block is kept within the longest allowed",
  ssh_lockdown: "several intruders in a short time, so the decoy refuses everyone for a while",
} as const;
export type SshPolicyRule = keyof typeof SSH_POLICY_RULES;

/** What the decision needs from the database: earlier blocks and other recent intruders. */
export interface SshHistory {
  /** Blocks this address got before, within `repeatLookbackMs`. */
  readonly earlierBlocks: number;
  /** Addresses with a login at the decoy within `lockdownWindowMs`, this one included. */
  readonly recentIntruders: number;
}

export interface SshPolicyContext {
  readonly history: SshHistory;
  readonly allowlist: AddressRanges;
  readonly thresholds: SshThresholds;
}

export interface SshDecision {
  readonly action: "block" | "watch";
  readonly durationSeconds: number;
  readonly rules: SshPolicyRule[];
  readonly reason: string;
  /** The address, and `*` when a lockdown goes with the block. */
  readonly targets: string[];
}

/** A block's length: the base, longer per earlier block, never past the cap. Pure. */
export function blockSeconds(
  base: number,
  earlierBlocks: number,
  t: SshThresholds,
  rules: SshPolicyRule[],
): number {
  const wanted = Math.round(base * t.repeatFactor ** Math.max(0, earlierBlocks));
  if (earlierBlocks > 0) rules.push("ssh_repeat_offender");
  if (wanted <= t.maxBlockSeconds) return wanted;
  rules.push("ssh_block_capped");
  return t.maxBlockSeconds;
}

/**
 * The final word on an SSH incident. Plain code; the Analyst and Commander only explain it. Nobody
 * uses the decoy for real, so the verdict can't spare an address, but the allowlist always does:
 * - an allowlisted address is never blocked (`watch`);
 * - a login (`ssh_intrusion`): block for `intrusionBlockSeconds` (the block also kicks it out), and
 *   when `lockdownIntrusions` addresses got in within `lockdownWindowMs`, a lockdown too;
 * - many failed logins (`ssh_guessing`): block for `guessingBlockSeconds`;
 * - an address blocked before gets `repeatFactor` times longer per earlier block, up to the cap;
 * - connections without a login attempt alone (`ssh_scan`): only watched;
 * - every block and lockdown has an expiry; nothing is permanent.
 */
export function applySshPolicy(
  incident: { readonly address: string; readonly triggers: readonly Trigger[] },
  _analysis: Analysis,
  proposal: Proposal,
  ctx: SshPolicyContext,
): SshDecision {
  const t = ctx.thresholds;
  const rules: SshPolicyRule[] = [];
  const intrusion = incident.triggers.includes("ssh_intrusion");
  const guessing = incident.triggers.includes("ssh_guessing");
  let action: SshDecision["action"] = "watch";
  let durationSeconds = 0;
  const targets = [incident.address];
  if (ctx.allowlist.has(incident.address)) rules.push("ssh_allowlisted");
  else if (intrusion || guessing) {
    rules.push(intrusion ? "ssh_intrusion_blocks" : "ssh_guessing_blocks");
    action = "block";
    const base = intrusion ? t.intrusionBlockSeconds : t.guessingBlockSeconds;
    durationSeconds = blockSeconds(base, ctx.history.earlierBlocks, t, rules);
    if (intrusion && ctx.history.recentIntruders >= t.lockdownIntrusions) {
      rules.push("ssh_lockdown");
      targets.push(LOCKDOWN_TARGET);
    }
  } else rules.push("ssh_scan_watched");
  const lead =
    proposal.action === action ? "Policy" : `Policy changed ${proposal.action} to ${action}`;
  return {
    action,
    durationSeconds,
    rules,
    reason: `${proposal.reason} ${lead}: ${rules.map((r) => SSH_POLICY_RULES[r]).join("; ")}.`,
    targets,
  };
}
