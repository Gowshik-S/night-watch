import { z } from "zod";

/** What the Analyst concludes about an incident. */
export const VERDICTS = ["attack", "real_rush", "unclear"] as const;
export type Verdict = (typeof VERDICTS)[number];

/** `intrusion`: someone logged in to the decoy SSH server (docs/12-phase-ssh-watch.md). */
export const ATTACK_TYPES = ["flood", "scan", "password_guessing", "intrusion", "other"] as const;
export type AttackType = (typeof ATTACK_TYPES)[number];

/** The fixed list of actions the Commander may pick from. */
export const COMMANDER_ACTIONS = [
  "watch",
  "slow_down",
  "trap",
  "request_fix",
  "escalate",
  // SSH watch: block an address at the decoy SSH server (and kick its sessions); it expires.
  "block",
] as const;
export type CommanderAction = (typeof COMMANDER_ACTIONS)[number];

/** What Night Watch puts on the decoy SSH server: a block on one address, or a lockdown for all. */
export const SSH_LIMIT_KINDS = ["ssh_block", "ssh_lockdown"] as const;
export type SshLimitKind = (typeof SSH_LIMIT_KINDS)[number];

/** Every kind of action the Responder records: a Commander action or an SSH limit. */
export const ACTION_KINDS = [...COMMANDER_ACTIONS, ...SSH_LIMIT_KINDS] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export function isSshLimit(kind: string): kind is SshLimitKind {
  return (SSH_LIMIT_KINDS as readonly string[]).includes(kind);
}

/** Actions that limit a visitor in the demo shop. */
export const BLOCKING_ACTIONS: readonly CommanderAction[] = ["slow_down", "trap"];

export function isBlocking(action: CommanderAction): boolean {
  return BLOCKING_ACTIONS.includes(action);
}

/** Longest evidence text an agent may return; it goes into the morning report. */
export const MAX_EVIDENCE_CHARS = 400;

/** The Analyst's structured output. Every AI answer is checked against it. */
export const analysisSchema = z.strictObject({
  verdict: z.enum(VERDICTS),
  confidence: z.number().min(0).max(1),
  attack_type: z.enum(ATTACK_TYPES).nullable(),
  evidence: z.string().min(1).max(MAX_EVIDENCE_CHARS),
});
export type Analysis = z.infer<typeof analysisSchema>;

/** Longest action a Commander may propose (the policy clamps it further). */
export const MAX_PROPOSED_DURATION_SECONDS = 24 * 60 * 60;

/** The Commander's structured output: a proposal that plain-code policy then checks. */
export const proposalSchema = z.strictObject({
  action: z.enum(COMMANDER_ACTIONS),
  duration_seconds: z.int().min(0).max(MAX_PROPOSED_DURATION_SECONDS),
  reason: z.string().min(1).max(MAX_EVIDENCE_CHARS),
});
export type Proposal = z.infer<typeof proposalSchema>;
