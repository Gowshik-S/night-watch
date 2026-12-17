import { z } from "zod";
import { inTransaction, type Db } from "./database.js";

/** The kinds of things that happen to Night Watch's records. */
export const EVENT_TYPES = [
  "incident_opened",
  "incident_updated",
  "incident_status",
  "incident_closed",
  "decision_recorded",
  "action_starting",
  "action_done",
  "action_failed",
  "action_recorded",
  "action_reconciled",
  "action_expired",
  "fix_requested",
  "model_call",
  "workflow_failed",
  "shop_boot_seen",
  "shop_restarted",
  "action_reapplied",
  "action_reapply_failed",
  // Phase 6: Fixer and Judge.
  "fix_queued",
  "fix_step_starting",
  "fix_step_done",
  "fix_step_failed",
  "fix_pr_opened",
  "fix_rejected",
  "fix_failed",
  "fix_skipped",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface NewEvent {
  readonly type: EventType;
  readonly incidentId?: number | undefined;
  readonly actionId?: string | undefined;
  readonly data?: Readonly<Record<string, unknown>>;
}

const eventRow = z.object({
  id: z.number(),
  type: z.enum(EVENT_TYPES),
  incident_id: z.number().nullable(),
  action_id: z.string().nullable(),
  data: z.string(),
  created_at_ms: z.number(),
});

export interface EventRecord {
  readonly id: number;
  readonly type: EventType;
  readonly incidentId: number | null;
  readonly actionId: string | null;
  readonly data: Record<string, unknown>;
  readonly createdAtMs: number;
}

/** Appends one event. Events are never updated or deleted (the database enforces it). */
export function appendEvent(db: Db, event: NewEvent, nowMs: number): number {
  return inTransaction(db, () => {
    const result = db
      .prepare(
        "INSERT INTO events (type, incident_id, action_id, data, created_at_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        event.type,
        event.incidentId ?? null,
        event.actionId ?? null,
        JSON.stringify(event.data ?? {}),
        nowMs,
        new Date(nowMs).toISOString(),
      );
    return Number(result.lastInsertRowid);
  });
}

/** The demo shop's boot ID as last recorded (by a `shop_boot_seen` or `shop_restarted` event). */
export function lastShopBootId(db: Db): string | undefined {
  const row = db
    .prepare(
      `SELECT data FROM events WHERE type IN ('shop_boot_seen', 'shop_restarted')
       ORDER BY id DESC LIMIT 1`,
    )
    .get();
  if (row === undefined) return undefined;
  const data = z
    .object({ data: z.string() })
    .transform((r) => z.object({ boot_id: z.string() }).loose().safeParse(JSON.parse(r.data)))
    .parse(row);
  return data.success ? data.data.boot_id : undefined;
}

/** Events in sequence order, optionally only one type or one incident. */
export function listEvents(
  db: Db,
  filter: { readonly type?: EventType; readonly incidentId?: number } = {},
): EventRecord[] {
  const rows = db
    .prepare(
      `SELECT id, type, incident_id, action_id, data, created_at_ms FROM events
       WHERE (:type IS NULL OR type = :type) AND (:incident IS NULL OR incident_id = :incident)
       ORDER BY id`,
    )
    .all({ type: filter.type ?? null, incident: filter.incidentId ?? null });
  return rows.map((row) => {
    const parsed = eventRow.parse(row);
    return {
      id: parsed.id,
      type: parsed.type,
      incidentId: parsed.incident_id,
      actionId: parsed.action_id,
      data: z.record(z.string(), z.unknown()).parse(JSON.parse(parsed.data)),
      createdAtMs: parsed.created_at_ms,
    };
  });
}
