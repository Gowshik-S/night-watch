import { COMMANDER_ACTIONS, type CommanderAction } from "@night-watch/shared";
import { z } from "zod";
import { inTransaction, type Db } from "./database.js";
import { appendEvent, type EventType } from "./events.js";

export const ACTION_STATUSES = ["starting", "done", "failed", "recorded", "expired"] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

export interface NewAction {
  readonly actionId: string;
  readonly decisionId: number;
  readonly incidentId: number;
  readonly kind: CommanderAction;
  readonly target: string;
  readonly status: Extract<ActionStatus, "starting" | "recorded">;
  readonly expiresAtMs: number | null;
}

export interface ActionRecord extends Omit<NewAction, "status"> {
  readonly id: number;
  readonly status: ActionStatus;
  readonly error: string | null;
}

const actionRow = z.object({
  id: z.number(),
  action_id: z.string(),
  decision_id: z.number(),
  incident_id: z.number(),
  kind: z.enum(COMMANDER_ACTIONS),
  target: z.string(),
  status: z.enum(ACTION_STATUSES),
  expires_at_ms: z.number().nullable(),
  error: z.string().nullable(),
});

function toAction(raw: unknown): ActionRecord {
  const row = actionRow.parse(raw);
  return {
    id: row.id,
    actionId: row.action_id,
    decisionId: row.decision_id,
    incidentId: row.incident_id,
    kind: row.kind,
    target: row.target,
    status: row.status,
    expiresAtMs: row.expires_at_ms,
    error: row.error,
  };
}

const SELECT =
  "SELECT id, action_id, decision_id, incident_id, kind, target, status, expires_at_ms, error FROM actions";

export function getAction(db: Db, actionId: string): ActionRecord | undefined {
  const row = db.prepare(`${SELECT} WHERE action_id = ?`).get(actionId);
  return row === undefined ? undefined : toAction(row);
}

export function listActions(
  db: Db,
  filter: { readonly status?: ActionStatus; readonly incidentId?: number } = {},
): ActionRecord[] {
  return db
    .prepare(
      `${SELECT} WHERE (:status IS NULL OR status = :status) AND (:incident IS NULL OR incident_id = :incident) ORDER BY id`,
    )
    .all({ status: filter.status ?? null, incident: filter.incidentId ?? null })
    .map(toAction);
}

/**
 * Records an action unless its action_id exists (`ON CONFLICT DO NOTHING`, checked in the same
 * transaction). Returns the stored row and whether this call created it.
 */
export function recordAction(
  db: Db,
  action: NewAction,
  nowMs: number,
): { action: ActionRecord; created: boolean } {
  return inTransaction(db, () => {
    const now = new Date(nowMs).toISOString();
    const result = db
      .prepare(
        `INSERT INTO actions (action_id, decision_id, incident_id, kind, target, status, expires_at_ms, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (action_id) DO NOTHING`,
      )
      .run(
        action.actionId,
        action.decisionId,
        action.incidentId,
        action.kind,
        action.target,
        action.status,
        action.expiresAtMs,
        now,
        now,
      );
    const created = Number(result.changes) === 1;
    if (created) {
      appendEvent(
        db,
        {
          type: action.status === "starting" ? "action_starting" : "action_recorded",
          incidentId: action.incidentId,
          actionId: action.actionId,
          data: { kind: action.kind, target: action.target, expires_at_ms: action.expiresAtMs },
        },
        nowMs,
      );
    }
    const stored = getAction(db, action.actionId);
    if (stored === undefined) throw new Error(`action ${action.actionId} was not stored`);
    return { action: stored, created };
  });
}

const STATUS_EVENT: Record<Exclude<ActionStatus, "starting" | "recorded">, EventType> = {
  done: "action_done",
  failed: "action_failed",
  expired: "action_expired",
};

/** Moves an action to done, failed or expired, and appends the matching event. */
export function setActionStatus(
  db: Db,
  actionId: string,
  status: Exclude<ActionStatus, "starting" | "recorded">,
  nowMs: number,
  details: { readonly error?: string; readonly eventType?: EventType } = {},
): void {
  inTransaction(db, () => {
    const action = getAction(db, actionId);
    if (action === undefined) throw new Error(`action ${actionId} does not exist`);
    db.prepare("UPDATE actions SET status = ?, error = ?, updated_at = ? WHERE action_id = ?").run(
      status,
      details.error ?? null,
      new Date(nowMs).toISOString(),
      actionId,
    );
    appendEvent(
      db,
      {
        type: details.eventType ?? STATUS_EVENT[status],
        incidentId: action.incidentId,
        actionId,
        data: {
          kind: action.kind,
          target: action.target,
          status,
          ...(details.error === undefined ? {} : { error: details.error }),
        },
      },
      nowMs,
    );
  });
}

/** Applied limits whose expiry time has passed. */
export function dueToExpire(db: Db, nowMs: number): ActionRecord[] {
  return db
    .prepare(
      `${SELECT} WHERE status = 'done' AND expires_at_ms IS NOT NULL AND expires_at_ms <= ? ORDER BY id`,
    )
    .all(nowMs)
    .map(toAction);
}

/** Applied limits that have not expired yet, oldest first. */
export function stillValid(db: Db, nowMs: number): ActionRecord[] {
  return db
    .prepare(
      `${SELECT} WHERE status = 'done' AND expires_at_ms IS NOT NULL AND expires_at_ms > ? ORDER BY id`,
    )
    .all(nowMs)
    .map(toAction);
}

/** How many of an incident's limits are still applied or being applied. */
export function activeActionCount(db: Db, incidentId: number): number {
  const row = db
    .prepare(
      "SELECT count(*) AS n FROM actions WHERE incident_id = ? AND status IN ('starting', 'done')",
    )
    .get(incidentId);
  return z.object({ n: z.number() }).parse(row).n;
}
