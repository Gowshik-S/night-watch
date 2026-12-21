import { z } from "zod";
import type { SubjectKind } from "../sentinel/aggregate.js";
import { TRIGGERS, mergeTriggers, type Trigger } from "../sentinel/detect.js";
import {
  incidentSignalsSchema,
  visitorProfileSchema,
  type IncidentSignals,
  type VisitorProfile,
} from "../sentinel/signals.js";
import { inTransaction, type Db } from "./database.js";
import { appendEvent } from "./events.js";

export const INCIDENT_STATUSES = [
  "open",
  "watching",
  "acted",
  "escalated",
  "fix_requested",
  "closed",
] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
/** Statuses in which an incident still collects evidence; at most one per subject. */
export const OPEN_STATUSES: readonly IncidentStatus[] = INCIDENT_STATUSES.filter(
  (s) => s !== "closed",
);

/** What the latest decision saw: the incident's triggers and signals at that time. */
export const decidedSnapshotSchema = z.strictObject({
  triggers: z.array(z.enum(TRIGGERS)),
  signals: incidentSignalsSchema,
});
export type DecidedSnapshot = z.infer<typeof decidedSnapshotSchema>;

/** The stored snapshot, or null when there is none or it no longer parses (no early re-decide). */
function parseSnapshot(text: string | null): DecidedSnapshot | null {
  if (text === null) return null;
  try {
    const parsed = decidedSnapshotSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface Incident {
  readonly id: number;
  readonly subjectKind: SubjectKind;
  readonly subject: string;
  readonly address: string;
  readonly status: IncidentStatus;
  readonly revision: number;
  readonly decidedRevision: number;
  readonly triggers: Trigger[];
  readonly signals: IncidentSignals;
  readonly visitorIds: string[];
  /** Per-visitor numbers from the latest evidence, busiest first. */
  readonly visitorProfiles: VisitorProfile[];
  /** The revision at which visitor IDs the incident had not seen last appeared (0: never). */
  readonly newVisitorsRevision: number;
  readonly evidence: string;
  readonly firstSeenMs: number;
  readonly lastSeenMs: number;
  readonly lastDecidedMs: number | null;
  /** What the latest decision saw (null before the first one). */
  readonly decidedSnapshot: DecidedSnapshot | null;
  /** Log time of the latest decision made while the incident had escalated (null: none yet). */
  readonly escalationDecidedMs: number | null;
}

const incidentRow = z.object({
  id: z.number(),
  subject_kind: z.enum(["visitor", "address"]),
  subject: z.string(),
  address: z.string(),
  status: z.enum(INCIDENT_STATUSES),
  revision: z.number(),
  decided_revision: z.number(),
  triggers: z.string(),
  signals: z.string(),
  visitor_ids: z.string(),
  visitor_profiles: z.string(),
  new_visitors_revision: z.number(),
  evidence: z.string(),
  first_seen_ms: z.number(),
  last_seen_ms: z.number(),
  last_decided_ms: z.number().nullable(),
  decided_snapshot: z.string().nullable(),
  escalation_decided_ms: z.number().nullable(),
});

function toIncident(raw: unknown): Incident {
  const row = incidentRow.parse(raw);
  return {
    id: row.id,
    subjectKind: row.subject_kind,
    subject: row.subject,
    address: row.address,
    status: row.status,
    revision: row.revision,
    decidedRevision: row.decided_revision,
    triggers: z.array(z.enum(TRIGGERS)).parse(JSON.parse(row.triggers)),
    signals: incidentSignalsSchema.parse(JSON.parse(row.signals)),
    visitorIds: z.array(z.string()).parse(JSON.parse(row.visitor_ids)),
    visitorProfiles: z.array(visitorProfileSchema).parse(JSON.parse(row.visitor_profiles)),
    newVisitorsRevision: row.new_visitors_revision,
    evidence: row.evidence,
    firstSeenMs: row.first_seen_ms,
    lastSeenMs: row.last_seen_ms,
    lastDecidedMs: row.last_decided_ms,
    decidedSnapshot: parseSnapshot(row.decided_snapshot),
    escalationDecidedMs: row.escalation_decided_ms,
  };
}

const SELECT = `SELECT id, subject_kind, subject, address, status, revision, decided_revision, triggers,
  signals, visitor_ids, visitor_profiles, new_visitors_revision, evidence, first_seen_ms, last_seen_ms,
  last_decided_ms, decided_snapshot, escalation_decided_ms FROM incidents`;
const OPEN_SQL = OPEN_STATUSES.map((s) => `'${s}'`).join(", ");

export function getIncident(db: Db, id: number): Incident | undefined {
  const row = db.prepare(`${SELECT} WHERE id = ?`).get(id);
  return row === undefined ? undefined : toIncident(row);
}

export function requireIncident(db: Db, id: number): Incident {
  const incident = getIncident(db, id);
  if (incident === undefined) throw new Error(`incident ${String(id)} does not exist`);
  return incident;
}

export function listIncidents(db: Db): Incident[] {
  return db.prepare(`${SELECT} ORDER BY id`).all().map(toIncident);
}

export function findOpenIncident(db: Db, kind: SubjectKind, subject: string): Incident | undefined {
  const row = db
    .prepare(`${SELECT} WHERE subject_kind = ? AND subject = ? AND status IN (${OPEN_SQL})`)
    .get(kind, subject);
  return row === undefined ? undefined : toIncident(row);
}

/** New evidence about one subject, as Sentinel found it. */
export interface Evidence {
  readonly subjectKind: SubjectKind;
  readonly subject: string;
  readonly address: string;
  readonly triggers: readonly Trigger[];
  readonly signals: IncidentSignals;
  readonly visitorIds: readonly string[];
  /** Per-visitor numbers, busiest first. */
  readonly visitorProfiles?: readonly VisitorProfile[];
  readonly summary: string;
  /** Log time of the evidence. */
  readonly seenMs: number;
}

export interface UpsertResult {
  readonly kind: "opened" | "merged";
  readonly id: number;
}

/**
 * Opens an incident for the subject, or merges the evidence into its open one (at most one open
 * incident per subject, also enforced by a unique index).
 */
export function upsertIncident(
  db: Db,
  evidence: Evidence,
  maxVisitorIds: number,
  nowMs: number,
): UpsertResult {
  return inTransaction(db, () => {
    const now = new Date(nowMs).toISOString();
    const open = findOpenIncident(db, evidence.subjectKind, evidence.subject);
    const profiles = JSON.stringify((evidence.visitorProfiles ?? []).slice(0, maxVisitorIds));
    if (open === undefined) {
      const result = db
        .prepare(
          `INSERT INTO incidents (subject_kind, subject, address, status, revision, triggers, signals,
             visitor_ids, visitor_profiles, evidence, first_seen_ms, last_seen_ms, opened_at, updated_at)
           VALUES (?, ?, ?, 'open', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          evidence.subjectKind,
          evidence.subject,
          evidence.address,
          JSON.stringify(evidence.triggers),
          JSON.stringify(evidence.signals),
          JSON.stringify(evidence.visitorIds.slice(0, maxVisitorIds)),
          profiles,
          evidence.summary,
          evidence.seenMs,
          evidence.seenMs,
          now,
          now,
        );
      const id = Number(result.lastInsertRowid);
      appendEvent(
        db,
        {
          type: "incident_opened",
          incidentId: id,
          data: { triggers: evidence.triggers, subject_kind: evidence.subjectKind },
        },
        nowMs,
      );
      return { kind: "opened", id };
    }
    const triggers = mergeTriggers(open.triggers, evidence.triggers);
    const known = new Set(open.visitorIds);
    const newVisitors = evidence.visitorIds.filter((id) => !known.has(id)).length;
    const visitorIds = [...new Set([...evidence.visitorIds, ...open.visitorIds])].slice(
      0,
      maxVisitorIds,
    );
    const revision = open.revision + 1;
    db.prepare(
      `UPDATE incidents SET revision = ?, triggers = ?, signals = ?, visitor_ids = ?,
         visitor_profiles = ?, new_visitors_revision = ?, evidence = ?,
         last_seen_ms = max(last_seen_ms, ?), updated_at = ? WHERE id = ?`,
    ).run(
      revision,
      JSON.stringify(triggers),
      JSON.stringify(evidence.signals),
      JSON.stringify(visitorIds),
      profiles,
      newVisitors > 0 ? revision : open.newVisitorsRevision,
      evidence.summary,
      evidence.seenMs,
      now,
      open.id,
    );
    appendEvent(
      db,
      {
        type: "incident_updated",
        incidentId: open.id,
        data: { revision, triggers, new_visitors: newVisitors },
      },
      nowMs,
    );
    return { kind: "merged", id: open.id };
  });
}

/**
 * Changes an incident's status and records why. `closed` is final: a closed incident is never
 * changed again (returns false), since reopening it could clash with a newer open incident for the
 * same subject. New evidence about the subject opens a new incident instead.
 */
export function setIncidentStatus(
  db: Db,
  id: number,
  status: IncidentStatus,
  reason: string,
  nowMs: number,
): boolean {
  return inTransaction(db, () => {
    const current = getIncident(db, id);
    if (current === undefined) throw new Error(`incident ${String(id)} does not exist`);
    if (current.status === "closed") return false;
    const closedAt = status === "closed" ? new Date(nowMs).toISOString() : null;
    db.prepare(
      "UPDATE incidents SET status = ?, updated_at = ?, closed_at = coalesce(?, closed_at) WHERE id = ?",
    ).run(status, new Date(nowMs).toISOString(), closedAt, id);
    appendEvent(
      db,
      {
        type: status === "closed" ? "incident_closed" : "incident_status",
        incidentId: id,
        data: { status, reason },
      },
      nowMs,
    );
    return true;
  });
}

/** What a decision saw, kept with the incident to tell a later escalation. */
export interface DecidedState {
  readonly snapshot: { readonly triggers: readonly Trigger[]; readonly signals: IncidentSignals };
  /** The incident had escalated since the decision before: starts the escalation cooldown. */
  readonly escalated: boolean;
}

/**
 * Records which revision of the incident a decision covered and, when given, what it saw (and
 * whether it was made on an escalation, at log time `logMs`).
 */
export function markDecided(
  db: Db,
  id: number,
  revision: number,
  logMs: number,
  nowMs: number,
  state?: DecidedState,
): void {
  db.prepare(
    `UPDATE incidents SET decided_revision = max(decided_revision, ?), last_decided_ms = ?,
       decided_snapshot = coalesce(?, decided_snapshot),
       escalation_decided_ms = CASE WHEN ? THEN ? ELSE escalation_decided_ms END,
       updated_at = ? WHERE id = ?`,
  ).run(
    revision,
    logMs,
    state === undefined ? null : JSON.stringify(state.snapshot),
    state?.escalated === true ? 1 : 0,
    logMs,
    new Date(nowMs).toISOString(),
    id,
  );
}

/**
 * Closes open incidents with no new evidence since `beforeMs` (log time). Returns their ids. An
 * incident never decided stays open until it is: an attack found early in a backlog is over by the
 * time the backlog is read, but it still gets a verdict for the morning report.
 */
export function closeQuietIncidents(db: Db, beforeMs: number, nowMs: number): number[] {
  return inTransaction(db, () => {
    const ids = db
      .prepare(
        `SELECT id FROM incidents WHERE status IN (${OPEN_SQL}) AND last_seen_ms < ?
           AND NOT (status = 'open' AND decided_revision = 0) ORDER BY id`,
      )
      .all(beforeMs)
      .map((row) => z.object({ id: z.number() }).parse(row).id);
    for (const id of ids) setIncidentStatus(db, id, "closed", "no new evidence", nowMs);
    return ids;
  });
}

/**
 * Incidents that need a (new) decision: open ones never decided, and decided ones in any status but
 * closed (watching, acted, escalated, fix_requested) that got new evidence, once `reanalyseAfterMs`
 * of log time has passed since the last decision. While an attack goes on, no status is a dead end.
 * An address incident whose evidence brought visitor IDs it had not seen (bots rotating their IDs)
 * is decided again without waiting. With `escalation`, so is one whose numbers grew materially since
 * its last decision (`escalation.escalated`), at most once per `escalation.cooldownMs` of log time.
 */
export function pendingIncidents(
  db: Db,
  reanalyseAfterMs: number,
  escalation?: EscalationRule,
): Incident[] {
  return db
    .prepare(
      `${SELECT} WHERE (status = 'open' AND decided_revision = 0)
         OR (status IN (${OPEN_SQL}) AND decided_revision > 0 AND revision > decided_revision)
       ORDER BY id`,
    )
    .all()
    .map(toIncident)
    .filter((incident) => dueForDecision(incident, reanalyseAfterMs, escalation));
}

/** When a decided incident with new evidence is decided again early, because it grew. */
export interface EscalationRule {
  readonly cooldownMs: number;
  /** Whether the incident grew materially since the decision its snapshot holds. */
  readonly escalated: (incident: Incident) => boolean;
}

/**
 * Whether an incident `pendingIncidents` read needs a decision now (see there). Pure. Expects an
 * open incident never decided, or one with evidence newer than its last decision.
 */
export function dueForDecision(
  incident: Incident,
  reanalyseAfterMs: number,
  escalation?: EscalationRule,
): boolean {
  if (incident.decidedRevision === 0) return true;
  if (incident.lastSeenMs - (incident.lastDecidedMs ?? 0) >= reanalyseAfterMs) return true;
  if (incident.subjectKind === "address" && incident.newVisitorsRevision > incident.decidedRevision)
    return true;
  if (escalation?.escalated(incident) !== true) return false;
  const last = incident.escalationDecidedMs;
  return last === null || incident.lastSeenMs - last >= escalation.cooldownMs;
}
