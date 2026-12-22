/**
 * Reads events for the night-shift log in sequence order, with the rows each line needs: the
 * incident's triggers and signals, the (immutable) decision, the expiry an action started with
 * (from its `action_starting` event, so the line never changes) and the weak spot a fix is for.
 */
import { z } from "zod";
import type { Db } from "../db/database.js";
import type { ShiftDecision, ShiftEvent, ShiftIncident } from "./format.js";

/** The time range a night covers (`endMs` exclusive); null: every event. */
export interface ShiftWindow {
  readonly startMs: number;
  readonly endMs: number;
}

const eventRow = z.object({
  id: z.number(),
  type: z.string(),
  incident_id: z.number().nullable(),
  action_id: z.string().nullable(),
  data: z.string(),
  created_at_ms: z.number(),
});

const incidentRow = z.object({
  subject_kind: z.string(),
  triggers: z.string(),
  signals: z.string(),
});

const decisionRow = z.object({
  verdict: z.string(),
  confidence: z.number(),
  attack_type: z.string().nullable(),
  analysis_source: z.string(),
  final_action: z.string(),
  final_duration_seconds: z.number(),
});

const record = z.record(z.string(), z.unknown());

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  const parsed = record.safeParse(value);
  return parsed.success ? parsed.data : {};
}

function incidentOf(db: Db, id: number | null): ShiftIncident | undefined {
  if (id === null) return undefined;
  const row = incidentRow.safeParse(
    db.prepare("SELECT subject_kind, triggers, signals FROM incidents WHERE id = ?").get(id),
  );
  if (!row.success) return undefined;
  const triggers = z.array(z.string()).safeParse(parseJson(row.data.triggers));
  return {
    subjectKind: row.data.subject_kind,
    triggers: triggers.success ? triggers.data : [],
    signals: asRecord(parseJson(row.data.signals)),
  };
}

function decisionOf(db: Db, data: Record<string, unknown>): ShiftDecision | undefined {
  const id = data.decision_id;
  if (typeof id !== "number") return undefined;
  const row = decisionRow.safeParse(
    db
      .prepare(
        `SELECT verdict, confidence, attack_type, analysis_source, final_action, final_duration_seconds
           FROM decisions WHERE id = ?`,
      )
      .get(id),
  );
  if (!row.success) return undefined;
  return {
    verdict: row.data.verdict,
    confidence: row.data.confidence,
    attackType: row.data.attack_type,
    analysisSource: row.data.analysis_source,
    finalAction: row.data.final_action,
    finalDurationSeconds: row.data.final_duration_seconds,
  };
}

function startedExpiry(db: Db, actionId: string | null): number | null {
  if (actionId === null) return null;
  const row = z
    .object({ data: z.string() })
    .safeParse(
      db
        .prepare(
          "SELECT data FROM events WHERE type = 'action_starting' AND action_id = ? ORDER BY id LIMIT 1",
        )
        .get(actionId),
    );
  if (!row.success) return null;
  const expires = asRecord(parseJson(row.data.data)).expires_at_ms;
  return typeof expires === "number" ? expires : null;
}

function weaknessOf(db: Db, incidentId: number | null): string | null {
  if (incidentId === null) return null;
  const row = z
    .object({ weakness: z.string() })
    .safeParse(db.prepare("SELECT weakness FROM fixes WHERE incident_id = ?").get(incidentId));
  return row.success ? row.data.weakness : null;
}

const ACTION_TYPES = new Set(["action_done", "action_failed", "action_expired"]);
const FIX_TYPES = new Set([
  "fix_started",
  "tirion_run_finished",
  "pr_opened",
  "fix_requested",
  "fix_failed",
]);

/** Adds what the event's line needs from other rows. */
function withContext(db: Db, event: ShiftEvent): ShiftEvent {
  if (event.type === "incident_opened")
    return { ...event, incident: incidentOf(db, event.incidentId) };
  if (event.type === "decision_recorded") return { ...event, decision: decisionOf(db, event.data) };
  if (ACTION_TYPES.has(event.type))
    return { ...event, expiresAtMs: startedExpiry(db, event.actionId) };
  if (FIX_TYPES.has(event.type)) return { ...event, weakness: weaknessOf(db, event.incidentId) };
  return event;
}

/**
 * Up to `limit` events after event id `afterId`, in id order, only those inside `window` when one
 * is given, each with its context.
 */
export function readShiftEvents(
  db: Db,
  afterId: number,
  window: ShiftWindow | null,
  limit = 1000,
): ShiftEvent[] {
  const rows = db
    .prepare(
      `SELECT id, type, incident_id, action_id, data, created_at_ms FROM events
       WHERE id > :after AND (:from IS NULL OR (created_at_ms >= :from AND created_at_ms < :to))
       ORDER BY id LIMIT :limit`,
    )
    .all({
      after: afterId,
      from: window?.startMs ?? null,
      to: window?.endMs ?? null,
      limit,
    });
  return rows.map((raw) => {
    const row = eventRow.parse(raw);
    return withContext(db, {
      id: row.id,
      type: row.type,
      incidentId: row.incident_id,
      actionId: row.action_id,
      data: asRecord(parseJson(row.data)),
      createdAtMs: row.created_at_ms,
    });
  });
}
