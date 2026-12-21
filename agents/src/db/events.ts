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
  "action_skipped",
  "action_superseded",
  "action_unreachable",
  "decision_resumed",
  "windows_pruned",
  "process_started",
  "process_stopped",
  "process_stopped_detected",
  "incident_resumed",
  "workflow_step_indeterminate",
  "workflow_resume_refused",
  // Phase 5: decoys, the decoy key and the trap.
  "decoy_hit",
  "decoy_key_rotated",
  "decoy_key_pushed",
  "decoy_key_push_failed",
  "visitor_trapped",
  "trap_expired",
  // trap_requests rows deleted after NW_TRAP_RETENTION_HOURS (audit trail, like windows_pruned).
  "trap_requests_pruned",
  // Phase 6: Fixer and Judge (fix_requested is above). The dashboard shows fix_started,
  // tirion_run_finished, judge_check, pr_opened, sonar_gate and fix_failed (also for rejected
  // and skipped fixes); fix_queued and the fix_step_* records are the Fixer's audit trail.
  "fix_queued",
  "fix_started",
  "fix_step_starting",
  "fix_step_done",
  "fix_step_failed",
  "tirion_run_finished",
  "judge_check",
  "pr_opened",
  "sonar_gate",
  "fix_failed",
  // Phase 7: the morning report. The dashboard shows report_written and report_delivered (ok:
  // false for a failed delivery); report_delivery_starting is the Reporter's audit trail. Restarts
  // come from process_started and process_stopped_detected above.
  "report_written",
  "report_delivery_starting",
  "report_delivered",
  // The SSH watch: ssh_observations rows deleted after the retention (audit trail), and the
  // ssh-trap's boot ID (seen first, then each restart) so lost blocks are put back.
  "ssh_observations_pruned",
  "ssh_trap_boot_seen",
  "ssh_trap_restarted",
  // Public mode: the decoy saw a connection from a private or Docker gateway address, so Docker may
  // be hiding internet clients' addresses (and the allowlist would ignore every attacker).
  "ssh_address_warning",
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

/** The ssh-trap's boot ID as last recorded (`ssh_trap_boot_seen` or `ssh_trap_restarted`). */
export function lastSshTrapBootId(db: Db): string | undefined {
  const row = db
    .prepare(
      `SELECT data FROM events WHERE type IN ('ssh_trap_boot_seen', 'ssh_trap_restarted')
       ORDER BY id DESC LIMIT 1`,
    )
    .get();
  if (row === undefined) return undefined;
  const parsed = z
    .object({ data: z.string() })
    .transform((r) => z.object({ boot_id: z.string() }).loose().safeParse(JSON.parse(r.data)))
    .parse(row);
  return parsed.success ? parsed.data.boot_id : undefined;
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
