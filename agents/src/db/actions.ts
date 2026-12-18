import { COMMANDER_ACTIONS, type CommanderAction, type LimitKind } from "@night-watch/shared";
import { z } from "zod";
import { inTransaction, type Db } from "./database.js";
import { appendEvent, type EventType, type NewEvent } from "./events.js";

export const ACTION_STATUSES = [
  "starting",
  "done",
  "failed",
  "recorded",
  "expired",
  "skipped",
  "superseded",
] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

/** The statuses an action is created with. */
export type NewActionStatus = Extract<ActionStatus, "starting" | "recorded" | "skipped">;
/** The statuses an action moves to later. */
export type LaterActionStatus = Exclude<ActionStatus, NewActionStatus>;

export interface NewAction {
  readonly actionId: string;
  readonly decisionId: number;
  readonly incidentId: number;
  readonly kind: CommanderAction;
  readonly target: string;
  readonly status: NewActionStatus;
  readonly expiresAtMs: number | null;
  readonly error?: string;
}

export interface ActionRecord extends Omit<NewAction, "status" | "error"> {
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
  filter: {
    readonly status?: ActionStatus;
    readonly incidentId?: number;
    readonly decisionId?: number;
  } = {},
): ActionRecord[] {
  return db
    .prepare(
      `${SELECT} WHERE (:status IS NULL OR status = :status) AND (:incident IS NULL OR incident_id = :incident)
         AND (:decision IS NULL OR decision_id = :decision) ORDER BY id`,
    )
    .all({
      status: filter.status ?? null,
      incident: filter.incidentId ?? null,
      decision: filter.decisionId ?? null,
    })
    .map(toAction);
}

const CREATED_EVENT: Record<NewActionStatus, EventType> = {
  starting: "action_starting",
  recorded: "action_recorded",
  skipped: "action_skipped",
};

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
        `INSERT INTO actions (action_id, decision_id, incident_id, kind, target, status, expires_at_ms, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (action_id) DO NOTHING`,
      )
      .run(
        action.actionId,
        action.decisionId,
        action.incidentId,
        action.kind,
        action.target,
        action.status,
        action.expiresAtMs,
        action.error ?? null,
        now,
        now,
      );
    const created = Number(result.changes) === 1;
    if (created) {
      appendEvent(
        db,
        {
          type: CREATED_EVENT[action.status],
          incidentId: action.incidentId,
          actionId: action.actionId,
          data: {
            kind: action.kind,
            target: action.target,
            expires_at_ms: action.expiresAtMs,
            ...(action.error === undefined ? {} : { reason: action.error }),
          },
        },
        nowMs,
      );
    }
    const stored = getAction(db, action.actionId);
    if (stored === undefined) throw new Error(`action ${action.actionId} was not stored`);
    return { action: stored, created };
  });
}

const STATUS_EVENT: Record<LaterActionStatus, EventType> = {
  done: "action_done",
  failed: "action_failed",
  expired: "action_expired",
  superseded: "action_superseded",
};

/**
 * Moves an action to done, failed, expired or superseded, and appends the matching event. Moving an
 * action to the status it already has changes nothing (returns false), so two callers settling the
 * same action record it once.
 */
export function setActionStatus(
  db: Db,
  actionId: string,
  status: LaterActionStatus,
  nowMs: number,
  details: { readonly error?: string; readonly eventType?: EventType } = {},
): boolean {
  return inTransaction(db, () => {
    const action = getAction(db, actionId);
    if (action === undefined) throw new Error(`action ${actionId} does not exist`);
    if (action.status === status) return false;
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
    const trapEvent = trapEventFor(action, status);
    if (trapEvent !== undefined) appendEvent(db, trapEvent, nowMs);
    return true;
  });
}

/**
 * Phase 5: the trap's own event when a trap action changes status, so the dashboard and the report
 * see a visitor go into the trap (`visitor_trapped`) and come out (`trap_expired`). Pure.
 */
export function trapEventFor(
  action: ActionRecord,
  status: LaterActionStatus,
): NewEvent | undefined {
  if (action.kind !== "trap") return undefined;
  const base = { incidentId: action.incidentId, actionId: action.actionId };
  if (status === "done")
    return {
      ...base,
      type: "visitor_trapped",
      data: { visitor: action.target, expires_at_ms: action.expiresAtMs },
    };
  // Only a trap that was in force can end; one that never got applied was never a trap.
  if (action.status === "done" && (status === "expired" || status === "superseded"))
    return { ...base, type: "trap_expired", data: { visitor: action.target, reason: status } };
  return undefined;
}

/**
 * Notes why the outside call for a "starting" action did not go through (the shop was unreachable or
 * answered 5xx). The action stays "starting" and is retried; an event is appended only when the
 * reason changes, so a long outage doesn't flood the history.
 */
export function noteActionProblem(db: Db, actionId: string, problem: string, nowMs: number): void {
  inTransaction(db, () => {
    const action = getAction(db, actionId);
    if (action?.status !== "starting" || action.error === problem) return;
    db.prepare("UPDATE actions SET error = ?, updated_at = ? WHERE action_id = ?").run(
      problem,
      new Date(nowMs).toISOString(),
      actionId,
    );
    appendEvent(
      db,
      {
        type: "action_unreachable",
        incidentId: action.incidentId,
        actionId,
        data: { kind: action.kind, target: action.target, error: problem },
      },
      nowMs,
    );
  });
}

const LIMIT_STRENGTH: Readonly<Record<LimitKind, number>> = { slow_down: 1, trap: 2 };

/** Whether a limit already in force makes a new one pointless: it is stronger, or as strong and lasts as long. */
export function covers(
  existing: { readonly kind: LimitKind; readonly expiresAtMs: number },
  wanted: { readonly kind: LimitKind; readonly expiresAtMs: number },
): boolean {
  const a = LIMIT_STRENGTH[existing.kind];
  const b = LIMIT_STRENGTH[wanted.kind];
  return a > b || (a === b && existing.expiresAtMs >= wanted.expiresAtMs);
}

/** The visitor's limits that are applied or being applied and have not expired, oldest first. */
export function activeLimitsOn(db: Db, target: string, nowMs: number): ActionRecord[] {
  return db
    .prepare(
      `${SELECT} WHERE target = ? AND status IN ('starting', 'done') AND kind IN ('slow_down', 'trap')
         AND expires_at_ms > ? ORDER BY id`,
    )
    .all(target, nowMs)
    .map(toAction);
}

export interface NewLimit {
  readonly actionId: string;
  readonly decisionId: number;
  readonly incidentId: number;
  readonly kind: LimitKind;
  readonly target: string;
  readonly expiresAtMs: number;
}

/**
 * Records a limit as "starting", or as "skipped" when the visitor already has a limit that covers it
 * (two limits on one visitor would overwrite each other in the shop). The check and the insert
 * share one transaction; an action_id seen before returns the stored row unchanged.
 */
export function recordLimit(
  db: Db,
  limit: NewLimit,
  nowMs: number,
): { action: ActionRecord; created: boolean } {
  return inTransaction(db, () => {
    const stored = getAction(db, limit.actionId);
    if (stored !== undefined) return { action: stored, created: false };
    const covering = activeLimitsOn(db, limit.target, nowMs).find((existing) =>
      covers({ kind: existing.kind as LimitKind, expiresAtMs: existing.expiresAtMs ?? 0 }, limit),
    );
    return recordAction(
      db,
      {
        ...limit,
        status: covering === undefined ? "starting" : "skipped",
        ...(covering === undefined
          ? {}
          : { error: `covered by ${covering.kind} ${covering.actionId}` }),
      },
      nowMs,
    );
  });
}

/**
 * Marks the visitor's older applied limits as superseded once a newer one is in force: the shop
 * keeps one limit per visitor, so the newer one replaced them. Returns their action IDs.
 */
export function supersedeOlder(db: Db, action: ActionRecord, nowMs: number): string[] {
  return inTransaction(db, () => {
    const older = db
      .prepare(`${SELECT} WHERE target = ? AND status = 'done' AND id < ? ORDER BY id`)
      .all(action.target, action.id)
      .map(toAction);
    for (const old of older)
      setActionStatus(db, old.actionId, "superseded", nowMs, {
        error: `replaced by ${action.actionId}`,
      });
    return older.map((old) => old.actionId);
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
