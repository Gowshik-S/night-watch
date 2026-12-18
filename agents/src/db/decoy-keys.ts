import { MAX_RETIRED_DECOY_KEYS, decoyKeyId } from "@night-watch/shared";
import { z } from "zod";
import { inTransaction, type Db } from "./database.js";
import { appendEvent } from "./events.js";

export const PUSH_STATUSES = ["starting", "done", "failed"] as const;
export type PushStatus = (typeof PUSH_STATUSES)[number];

export interface DecoyKeyRecord {
  readonly id: number;
  readonly key: string;
  readonly keyId: string;
  readonly actionId: string;
  readonly incidentId: number | null;
  readonly status: "active" | "retired";
  readonly pushStatus: PushStatus;
  readonly error: string | null;
}

const row = z.object({
  id: z.number(),
  key: z.string(),
  key_id: z.string(),
  action_id: z.string(),
  incident_id: z.number().nullable(),
  status: z.enum(["active", "retired"]),
  push_status: z.enum(PUSH_STATUSES),
  error: z.string().nullable(),
});

function toRecord(raw: unknown): DecoyKeyRecord {
  const r = row.parse(raw);
  return {
    id: r.id,
    key: r.key,
    keyId: r.key_id,
    actionId: r.action_id,
    incidentId: r.incident_id,
    status: r.status,
    pushStatus: r.push_status,
    error: r.error,
  };
}

const SELECT =
  "SELECT id, key, key_id, action_id, incident_id, status, push_status, error FROM decoy_keys";

export function activeDecoyKey(db: Db): DecoyKeyRecord | undefined {
  const found = db.prepare(`${SELECT} WHERE status = 'active'`).get();
  return found === undefined ? undefined : toRecord(found);
}

export function decoyKeyByAction(db: Db, actionId: string): DecoyKeyRecord | undefined {
  const found = db.prepare(`${SELECT} WHERE action_id = ?`).get(actionId);
  return found === undefined ? undefined : toRecord(found);
}

export function listDecoyKeys(db: Db): DecoyKeyRecord[] {
  return db.prepare(`${SELECT} ORDER BY id`).all().map(toRecord);
}

/**
 * The IDs of the decoy keys `visitorId` sent, oldest first, from Sentinel's `decoy_hit` events
 * (which record only the key ID, never the key).
 */
export function decoyKeyIdsUsedBy(db: Db, visitorId: string): string[] {
  const rows = db
    .prepare(
      `SELECT json_extract(data, '$.key_id') AS key_id FROM events
       WHERE type = 'decoy_hit' AND json_extract(data, '$.visitor') = ?
         AND json_type(data, '$.key_id') = 'text'
       ORDER BY id`,
    )
    .all(visitorId);
  return [...new Set(rows.map((r) => z.object({ key_id: z.string() }).parse(r).key_id))];
}

/** The newest retired keys (the shop keeps recognising them), newest first. */
export function retiredDecoyKeys(db: Db, limit = MAX_RETIRED_DECOY_KEYS): string[] {
  return db
    .prepare("SELECT key FROM decoy_keys WHERE status = 'retired' ORDER BY id DESC LIMIT ?")
    .all(limit)
    .map((r) => z.object({ key: z.string() }).parse(r).key);
}

/**
 * Issues `newKey` for rotation `actionId` unless that rotation already happened: in one
 * transaction, the active key is retired and the new one becomes active (push "starting").
 * Returns the rotation's key row and whether this call created it.
 */
export function rotateDecoyKey(
  db: Db,
  rotation: { readonly actionId: string; readonly incidentId: number | null; readonly key: string },
  nowMs: number,
): { record: DecoyKeyRecord; created: boolean } {
  return inTransaction(db, () => {
    const existing = decoyKeyByAction(db, rotation.actionId);
    if (existing !== undefined) return { record: existing, created: false };
    const now = new Date(nowMs).toISOString();
    const previous = activeDecoyKey(db);
    if (previous !== undefined)
      db.prepare(
        "UPDATE decoy_keys SET status = 'retired', retired_at = ?, updated_at = ? WHERE id = ?",
      ).run(now, now, previous.id);
    db.prepare(
      `INSERT INTO decoy_keys (key, key_id, action_id, incident_id, status, push_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', 'starting', ?, ?)`,
    ).run(rotation.key, decoyKeyId(rotation.key), rotation.actionId, rotation.incidentId, now, now);
    appendEvent(
      db,
      {
        type: "decoy_key_rotated",
        incidentId: rotation.incidentId ?? undefined,
        actionId: rotation.actionId,
        data: {
          key_id: decoyKeyId(rotation.key),
          retired_key_id: previous?.keyId ?? null,
          reason: rotation.incidentId === null ? "issued" : "the fake decoy key was used",
        },
      },
      nowMs,
    );
    const record = decoyKeyByAction(db, rotation.actionId);
    if (record === undefined) throw new Error(`decoy key ${rotation.actionId} was not stored`);
    return { record, created: true };
  });
}

/** Records how pushing a key to the demo shop went, with a matching event. */
export function setDecoyKeyPush(
  db: Db,
  record: DecoyKeyRecord,
  status: Exclude<PushStatus, "starting">,
  nowMs: number,
  error?: string,
): void {
  inTransaction(db, () => {
    db.prepare("UPDATE decoy_keys SET push_status = ?, error = ?, updated_at = ? WHERE id = ?").run(
      status,
      error ?? null,
      new Date(nowMs).toISOString(),
      record.id,
    );
    appendEvent(
      db,
      {
        type: status === "done" ? "decoy_key_pushed" : "decoy_key_push_failed",
        incidentId: record.incidentId ?? undefined,
        actionId: record.actionId,
        data: { key_id: record.keyId, ...(error === undefined ? {} : { error }) },
      },
      nowMs,
    );
  });
}
