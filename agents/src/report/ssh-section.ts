import type { ActionRecord } from "../db/actions.js";
import type { SshObservation } from "../sentinel/ssh.js";
import { maskAddresses, preview, safeText } from "./privacy.js";

/** The SSH watch in the morning report: counts, and short masked previews of attacker text. */
export interface SshSummary {
  /** Login attempts at the decoy (failed plus successful). */
  readonly attempts: number;
  readonly failed_logins: number;
  /** Successful logins, and the distinct addresses that got in. */
  readonly intrusions: number;
  readonly intruders: number;
  /** Distinct addresses blocked at the decoy (blocks that took effect), and lockdowns. */
  readonly blocked_addresses: number;
  readonly lockdowns: number;
  /** Most tried usernames first, as plain previews. */
  readonly top_usernames: readonly string[];
  /** What intruders typed, first commands first, as plain previews (never run anywhere). */
  readonly intruder_commands: readonly string[];
  /** The busiest addresses, masked like web visitors' (last part hidden). */
  readonly top_addresses: readonly string[];
}

export const MAX_SSH_PREVIEWS = 5;
export const MAX_SSH_COMMANDS = 8;

const applied = (a: ActionRecord): boolean =>
  a.status === "done" || a.status === "expired" || a.status === "superseded";

function top(values: readonly string[], max: number): string[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([value]) => value);
}

/** Builds the SSH section from the night's observations and actions. Pure. */
export function sshSummary(
  observations: readonly SshObservation[],
  actions: readonly ActionRecord[],
): SshSummary {
  const failed = observations.filter((o) => o.kind === "auth_failed");
  const logins = observations.filter((o) => o.kind === "auth_success");
  const intruders = new Set(logins.map((o) => o.address));
  const usernames = [...failed, ...logins].flatMap((o) =>
    o.username === null ? [] : [o.username],
  );
  const commands = observations
    .filter((o) => o.kind === "command" && intruders.has(o.address) && o.detail !== null)
    // Spaces kept; markup, links and addresses removed or masked, cut short.
    .map((o) => safeText(o.detail ?? "", 60));
  const blocks = actions.filter((a) => a.kind === "ssh_block" && applied(a));
  return {
    attempts: failed.length + logins.length,
    failed_logins: failed.length,
    intrusions: logins.length,
    intruders: intruders.size,
    blocked_addresses: new Set(blocks.map((a) => a.target)).size,
    lockdowns: actions.filter((a) => a.kind === "ssh_lockdown" && applied(a)).length,
    top_usernames: top(usernames, MAX_SSH_PREVIEWS).map((u) => preview(u, 24)),
    intruder_commands: [...new Set(commands)].slice(0, MAX_SSH_COMMANDS),
    top_addresses: top(
      [...failed, ...logins].map((o) => o.address),
      MAX_SSH_PREVIEWS,
    ).map((address) => preview(maskAddresses(address), 40)),
  };
}

/** The report's lines about the SSH watch, or none on a night without SSH activity. Pure. */
export function sshLines(s: SshSummary): string[] {
  if (s.attempts === 0 && s.blocked_addresses === 0 && s.lockdowns === 0) return [];
  const lines = [
    `Decoy SSH server: ${String(s.attempts)} login attempts (${String(s.failed_logins)} failed), ${String(s.intrusions)} intrusions from ${String(s.intruders)} addresses, ${String(s.blocked_addresses)} addresses blocked, ${String(s.lockdowns)} lockdowns.`,
  ];
  if (s.top_usernames.length > 0)
    lines.push(`Most tried SSH usernames: ${s.top_usernames.join(", ")}.`);
  if (s.intruder_commands.length > 0)
    lines.push(`Intruders typed (nothing ran): ${s.intruder_commands.join(" ; ")}.`);
  return lines;
}
