/**
 * The SSH watch's Sentinel (docs/12-phase-ssh-watch.md): plain code, no AI. Reads the decoy SSH
 * server's log, keeps what matters as `ssh_observations`, and raises incidents per address:
 * `ssh_intrusion` for any login (immediate), `ssh_guessing` for many failed logins, `ssh_scan` for
 * connections that never try to log in. Usernames and commands are attacker-typed: they are
 * sanitised again here and stay data. Allowlisted addresses are never counted.
 */
import {
  parseSshSegmentName,
  redactText,
  sortSshSegments,
  sshLogLineSchema,
  type AddressRanges,
  type SshLogLine,
} from "@night-watch/shared";
import { z } from "zod";
import type { SshThresholds } from "../config/thresholds.js";
import { loadBootMaxima, loadCursor, saveBootMaxima, saveCursor } from "../db/cursor.js";
import { inTransaction, type Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";
import { findOpenIncident, setIncidentStatus, upsertIncident } from "../db/incidents.js";
import type { Trigger } from "./detect.js";
import { summarizeEvidence } from "./evidence.js";
import { SSH_SIGNAL_TEXT_MAX, type IncidentSignals } from "./signals.js";
import { readNewLines, type SegmentNaming } from "./tail.js";

export const SSH_CURSOR_KEY = "ssh";
/** Incidents about an address at the decoy are kept apart from web ones by this subject prefix. */
export const SSH_SUBJECT_PREFIX = "ssh:";
export const SSH_SEGMENTS: SegmentNaming = { sort: sortSshSegments, parse: parseSshSegmentName };
export const DEFAULT_SSH_READ_BYTES = 1024 * 1024;

export const SSH_OBSERVATION_KINDS = [
  "auth_failed",
  "auth_success",
  "command",
  "no_auth_session",
] as const;
export type SshObservationKind = (typeof SSH_OBSERVATION_KINDS)[number];

export interface SshObservation {
  readonly address: string;
  readonly kind: SshObservationKind;
  readonly username: string | null;
  /** The command (sanitised), or the password's short salted hash for a failed login. */
  readonly detail: string | null;
  readonly logMs: number;
}

export function sshSubject(address: string): string {
  return `${SSH_SUBJECT_PREFIX}${address}`;
}

export function isSshSubject(subject: string): boolean {
  return subject.startsWith(SSH_SUBJECT_PREFIX);
}

/** Attacker-typed text as Night Watch keeps it: printable ASCII, credentials redacted, short. */
export function cleanText(text: string, max = SSH_SIGNAL_TEXT_MAX): string {
  let plain = "";
  for (const char of text.slice(0, max * 2)) plain += char >= " " && char <= "~" ? char : "?";
  return redactText(plain).slice(0, max);
}

/** Parses log lines, keeping the valid ones; a bad line is counted, never fatal. Pure. */
export function parseSshLines(raw: readonly string[]): { lines: SshLogLine[]; bad: number } {
  const lines: SshLogLine[] = [];
  let bad = 0;
  for (const text of raw) {
    try {
      const parsed = sshLogLineSchema.safeParse(JSON.parse(text));
      if (parsed.success) lines.push(parsed.data);
      else bad += 1;
    } catch {
      bad += 1;
    }
  }
  return { lines, bad };
}

/** The observations a batch of lines gives, skipping allowlisted addresses. Pure. */
export function toObservations(
  lines: readonly SshLogLine[],
  allowlist: AddressRanges,
): SshObservation[] {
  const out: SshObservation[] = [];
  for (const line of lines) {
    if (line.allowlisted === true || allowlist.has(line.address)) continue;
    const base = { address: line.address, logMs: Date.parse(line.ts) };
    switch (line.event) {
      case "auth_attempt":
        if (!line.success)
          out.push({
            ...base,
            kind: "auth_failed",
            username: cleanText(line.username, 64),
            detail: line.password_hash ?? null,
          });
        break;
      case "auth_success":
        out.push({
          ...base,
          kind: "auth_success",
          username: cleanText(line.username, 64),
          detail: null,
        });
        break;
      case "command":
        out.push({ ...base, kind: "command", username: null, detail: cleanText(line.command) });
        break;
      case "session_end":
        if (line.auth_attempts === 0 && !line.authenticated && line.reason !== "shutdown")
          out.push({ ...base, kind: "no_auth_session", username: null, detail: null });
        break;
      default:
        break;
    }
  }
  return out;
}

/** A public-mode warning from the decoy: connections from a private or Docker gateway address. */
export interface SshAddressWarning {
  readonly address: string;
  readonly gateway: boolean;
  readonly ts: string;
}

/**
 * The decoy's `address_warning` lines. They are about allowlisted addresses, so they never become
 * observations; each one becomes an `ssh_address_warning` event for the night-shift log. Pure.
 */
export function addressWarnings(lines: readonly SshLogLine[]): SshAddressWarning[] {
  return lines.flatMap((line) =>
    line.event === "address_warning"
      ? [{ address: line.address, gateway: line.gateway, ts: line.ts }]
      : [],
  );
}

/** The most common values first (ties by first seen), at most `max`. */
function topValues(values: readonly string[], max: number): string[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([value]) => value);
}

export type SshSignals = NonNullable<IncidentSignals["ssh"]>;

/** One address's SSH numbers from its observations in the window. Pure. */
export function sshSignals(rows: readonly SshObservation[], t: SshThresholds): SshSignals {
  const failed = rows.filter((r) => r.kind === "auth_failed");
  const usernames = rows.flatMap((r) => (r.username === null ? [] : [r.username]));
  const commands = rows.flatMap((r) =>
    r.kind === "command" && r.detail !== null ? [r.detail] : [],
  );
  return {
    failed_logins: failed.length,
    logins: rows.filter((r) => r.kind === "auth_success").length,
    sessions_without_login: rows.filter((r) => r.kind === "no_auth_session").length,
    usernames: topValues(usernames, t.maxUsernames),
    // Commands in the order they were typed (the first ones say most about intent).
    commands: commands.slice(0, t.maxCommands),
    command_count: commands.length,
    distinct_passwords: new Set(failed.flatMap((r) => (r.detail === null ? [] : [r.detail]))).size,
  };
}

/** Which SSH thresholds the numbers cross. Pure. */
export function sshTriggers(s: SshSignals, t: SshThresholds): Trigger[] {
  const triggers: Trigger[] = [];
  if (s.failed_logins >= t.guessingAttempts) triggers.push("ssh_guessing");
  if (s.logins > 0) triggers.push("ssh_intrusion");
  if (s.sessions_without_login >= t.scanConnections) triggers.push("ssh_scan");
  return triggers;
}

/** The full incident signals of an SSH incident: the web numbers are 0. Pure. */
export function sshIncidentSignals(ssh: SshSignals, windowMs: number): IncidentSignals {
  return {
    window_seconds: windowMs / 1000,
    requests: 0,
    limited: 0,
    rps: 0,
    errors: 0,
    error_ratio: 0,
    login_attempts: 0,
    failed_logins: 0,
    decoy_hits: 0,
    decoy_key_uses: 0,
    visitors: 1,
    journey_visitors: 0,
    browse_share: 0,
    top_visitor_share: 1,
    journey_stages: 0,
    path_mix: { browse: 0, account: 0, upload: 0, order: 0, decoy: 0, other: 0 },
    top_path: null,
    top_path_share: 0,
    distinct_paths: 0,
    req_bytes: 0,
    res_bytes: 0,
    avg_duration_ms: 0,
    max_duration_ms: 0,
    user_agent: "unknown",
    ssh,
  };
}

const observationRow = z.object({
  address: z.string(),
  kind: z.enum(SSH_OBSERVATION_KINDS),
  username: z.string().nullable(),
  detail: z.string().nullable(),
  log_ms: z.number(),
});

/** Observations from `fromMs` (log time, inclusive) on; one address, or all. Oldest first. */
export function listSshObservations(
  db: Db,
  filter: { readonly address?: string; readonly fromMs?: number; readonly toMs?: number } = {},
): SshObservation[] {
  return db
    .prepare(
      `SELECT address, kind, username, detail, log_ms FROM ssh_observations
       WHERE (:address IS NULL OR address = :address) AND log_ms >= :from AND log_ms < :to
       ORDER BY log_ms, id`,
    )
    .all({
      address: filter.address ?? null,
      from: filter.fromMs ?? 0,
      to: filter.toMs ?? Number.MAX_SAFE_INTEGER,
    })
    .map((raw) => {
      const row = observationRow.parse(raw);
      return {
        address: row.address,
        kind: row.kind,
        username: row.username,
        detail: row.detail,
        logMs: row.log_ms,
      };
    });
}

export interface SshPollResult {
  readonly lines: number;
  readonly badLines: number;
  readonly opened: number[];
  readonly merged: number[];
  readonly pruned: number;
}

export interface SshSentinelOptions {
  readonly logDir: string;
  readonly thresholds: SshThresholds;
  readonly allowlist: AddressRanges;
  readonly now?: () => number;
  readonly maxReadBytes?: number;
}

/**
 * Reads new ssh-trap log lines and judges the addresses they touch. The reading position, the
 * observations and the incidents are committed in one transaction, like the web Sentinel's, so
 * after a crash no line is counted twice or skipped (lines seen before, by boot ID and sequence
 * number, are dropped too).
 */
export class SshSentinel {
  private readonly now: () => number;

  constructor(
    private readonly db: Db,
    private readonly options: SshSentinelOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  poll(): SshPollResult {
    const empty: SshPollResult = { lines: 0, badLines: 0, opened: [], merged: [], pruned: 0 };
    const cursor = loadCursor(this.db, SSH_CURSOR_KEY);
    const read = readNewLines(
      this.options.logDir,
      cursor,
      this.options.maxReadBytes ?? DEFAULT_SSH_READ_BYTES,
      SSH_SEGMENTS,
    );
    const next = read.cursor;
    if (next === undefined || (cursor?.segment === next.segment && cursor.offset === next.offset))
      return empty;
    const parsed = parseSshLines(read.lines);
    const seen = new Map(
      loadBootMaxima(
        this.db,
        parsed.lines.map((l) => l.boot_id),
      ),
    );
    const fresh = parsed.lines.filter((line) => {
      const max = seen.get(line.boot_id);
      if (max !== undefined && line.seq <= max) return false;
      seen.set(line.boot_id, line.seq);
      return true;
    });
    const observations = toObservations(fresh, this.options.allowlist);
    const nowMs = this.now();
    return inTransaction(this.db, () => {
      const insert = this.db.prepare(
        `INSERT INTO ssh_observations (address, kind, username, detail, log_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const createdAt = new Date(nowMs).toISOString();
      for (const o of observations)
        insert.run(o.address, o.kind, o.username, o.detail, o.logMs, createdAt);
      for (const w of addressWarnings(fresh))
        appendEvent(
          this.db,
          {
            type: "ssh_address_warning",
            data: { address: w.address, gateway: w.gateway, seen_at: w.ts },
          },
          nowMs,
        );
      const opened: number[] = [];
      const merged: number[] = [];
      for (const result of this.evaluate(observations, nowMs))
        (result.kind === "opened" ? opened : merged).push(result.id);
      saveCursor(this.db, SSH_CURSOR_KEY, next, nowMs);
      saveBootMaxima(this.db, seen, nowMs);
      const logEndMs = fresh.reduce((max, l) => Math.max(max, Date.parse(l.ts)), 0);
      if (fresh.length > 0) this.closeQuiet(logEndMs - this.options.thresholds.windowMs, nowMs);
      return {
        lines: fresh.length,
        badLines: parsed.bad,
        opened,
        merged: merged.filter((id) => !opened.includes(id)),
        pruned: this.prune(nowMs),
      };
    });
  }

  /** Judges every address with new observations over the window ending at its newest one. */
  private evaluate(
    observations: readonly SshObservation[],
    nowMs: number,
  ): { kind: "opened" | "merged"; id: number }[] {
    const t = this.options.thresholds;
    const newest = new Map<string, number>();
    for (const o of observations)
      newest.set(o.address, Math.max(newest.get(o.address) ?? 0, o.logMs));
    const results: { kind: "opened" | "merged"; id: number }[] = [];
    for (const [address, endMs] of newest) {
      const rows = listSshObservations(this.db, {
        address,
        fromMs: endMs - t.windowMs + 1,
        toMs: endMs + 1,
      });
      const ssh = sshSignals(rows, t);
      const triggers = sshTriggers(ssh, t);
      if (triggers.length === 0) continue;
      const signals = sshIncidentSignals(ssh, t.windowMs);
      // A login is decided at once: an open scan or guessing incident for the address ends, so the
      // intrusion opens a new incident instead of waiting for the merged one's re-analysis.
      const open = findOpenIncident(this.db, "address", sshSubject(address));
      if (
        open !== undefined &&
        triggers.includes("ssh_intrusion") &&
        !open.triggers.includes("ssh_intrusion")
      )
        setIncidentStatus(this.db, open.id, "closed", "followed by an intrusion", nowMs);
      results.push(
        upsertIncident(
          this.db,
          {
            subjectKind: "address",
            subject: sshSubject(address),
            address,
            triggers,
            signals,
            visitorIds: [],
            visitorProfiles: [],
            summary: summarizeEvidence("address", signals, triggers),
            seenMs: endMs,
          },
          1,
          nowMs,
        ),
      );
    }
    return results;
  }

  /**
   * Closes decided SSH incidents with no new evidence since `beforeMs` (log time), like the web
   * Sentinel does for its own, so a watched scan does not stay open all night without web traffic.
   * An incident whose block is still in force stays `acted` until the block expires.
   */
  private closeQuiet(beforeMs: number, nowMs: number): void {
    const ids = this.db
      .prepare(
        `SELECT id FROM incidents WHERE subject LIKE 'ssh:%' AND status IN ('open', 'watching', 'escalated')
           AND decided_revision > 0 AND last_seen_ms < ? ORDER BY id`,
      )
      .all(beforeMs)
      .map((row) => z.object({ id: z.number() }).parse(row).id);
    for (const id of ids) setIncidentStatus(this.db, id, "closed", "no new SSH evidence", nowMs);
  }

  /** Deletes observations older than the retention (agents' clock), with an event. */
  private prune(nowMs: number): number {
    const beforeMs = nowMs - this.options.thresholds.retentionMs;
    const pruned = Number(
      this.db.prepare("DELETE FROM ssh_observations WHERE log_ms < ?").run(beforeMs).changes,
    );
    if (pruned > 0)
      appendEvent(
        this.db,
        { type: "ssh_observations_pruned", data: { rows: pruned, before_ms: beforeMs } },
        nowMs,
      );
    return pruned;
  }
}
