import { MAX_EVIDENCE_CHARS } from "@night-watch/shared";
import type { SubjectKind } from "./aggregate.js";
import type { Trigger } from "./detect.js";
import type { IncidentSignals } from "./signals.js";

const TRIGGER_WORDS: Record<Trigger, string> = {
  high_rate: "high request rate",
  busy_address: "busy shared address",
  many_visitors: "many visitors on one address",
  failed_logins: "failed logins",
  decoy_hits: "decoy pages hit",
  many_errors: "many error responses",
  decoy_key_used: "the fake decoy key was used",
  ssh_guessing: "password guessing at the decoy SSH server",
  ssh_intrusion: "a login to the decoy SSH server",
  ssh_scan: "SSH connections without a login attempt",
};

const pct = (n: number): string => `${String(Math.round(n * 100))}%`;

/**
 * A short plain-words summary of the numbers, for the morning report. Built only from the signals,
 * never from log lines; the subject is named by kind, not by its ID.
 */
export function summarizeEvidence(
  kind: SubjectKind,
  signals: IncidentSignals,
  triggers: readonly Trigger[],
): string {
  if (signals.ssh !== undefined) return summarizeSshEvidence(signals.ssh, signals, triggers);
  const who =
    kind === "visitor"
      ? "One visitor"
      : `One shared address with ${String(signals.visitors)} visitors (${pct(signals.browse_share)} on shop journeys)`;
  const top =
    signals.top_path === null
      ? "no top path"
      : `top path ${signals.top_path.slice(0, 40)} at ${pct(signals.top_path_share)}`;
  const parts = [
    `${who}: ${String(signals.requests)} requests in ${String(signals.window_seconds)} s (${String(signals.rps)}/s)`,
    `${String(signals.distinct_paths)} paths, ${top}`,
    `${signals.user_agent} user agent`,
    `${String(signals.failed_logins)} failed logins`,
    `${String(signals.decoy_hits)} decoy hits`,
    ...(signals.decoy_key_uses > 0 ? [`${String(signals.decoy_key_uses)} decoy key uses`] : []),
    `${String(signals.errors)} errors`,
    `avg ${String(signals.avg_duration_ms)} ms`,
  ];
  const because =
    triggers.length > 0
      ? `. Flagged for: ${triggers.map((t) => TRIGGER_WORDS[t]).join(", ")}.`
      : ".";
  return `${parts.join(", ")}${because}`.slice(0, MAX_EVIDENCE_CHARS);
}

/** The summary of an SSH incident: counts only, never usernames or commands (attacker text). */
function summarizeSshEvidence(
  ssh: NonNullable<IncidentSignals["ssh"]>,
  signals: IncidentSignals,
  triggers: readonly Trigger[],
): string {
  const parts = [
    `One address at the decoy SSH server in ${String(signals.window_seconds)} s: ${String(ssh.failed_logins)} failed logins`,
    `${String(ssh.logins)} successful logins`,
    `${String(ssh.sessions_without_login)} connections without a login attempt`,
    `${String(ssh.usernames.length)} usernames tried`,
    `${String(ssh.command_count)} commands typed`,
  ];
  const because =
    triggers.length > 0
      ? `. Flagged for: ${triggers.map((t) => TRIGGER_WORDS[t]).join(", ")}.`
      : ".";
  return `${parts.join(", ")}${because}`.slice(0, MAX_EVIDENCE_CHARS);
}
