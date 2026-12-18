import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { z } from "zod";
import { inTransaction, type Db } from "./database.js";
import { INCIDENT_WORKFLOW, type WorkflowKind } from "./workflow-kinds.js";

/**
 * One process's claim on an incident's workflow. A lease expires unless renewed, and a lease whose
 * owner process is gone (same host, pid no longer alive) can be taken over at once, so a restart
 * after `kill -9` does not have to wait for the expiry.
 */
export interface LeaseOwner {
  readonly id: string;
  readonly host: string;
  readonly pid: number;
}

export interface LeaseOptions {
  readonly owner: LeaseOwner;
  readonly ttlMs: number;
  /** Whether a process with this pid is running on this host (default: `process.kill(pid, 0)`). */
  readonly isAlive?: (pid: number) => boolean;
}

export const DEFAULT_LEASE_TTL_MS = 30_000;

/** This process's identity: host, pid and a random part (pids are reused). */
export function processOwner(): LeaseOwner {
  return {
    id: `${hostname()}:${String(process.pid)}:${randomUUID().slice(0, 8)}`,
    host: hostname(),
    pid: process.pid,
  };
}

/** Whether a process with this pid exists (EPERM means it exists but is someone else's). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const leaseRow = z.object({
  owner: z.string(),
  owner_host: z.string(),
  owner_pid: z.number(),
  expires_at_ms: z.number(),
});

export interface LeaseHolder {
  readonly owner: string;
  readonly host: string;
  readonly pid: number;
  readonly expiresAtMs: number;
}

export function leaseHolder(
  db: Db,
  incidentId: number,
  kind: WorkflowKind = INCIDENT_WORKFLOW,
): LeaseHolder | undefined {
  const raw = db
    .prepare(
      `SELECT owner, owner_host, owner_pid, expires_at_ms FROM ${kind.leaseTable} WHERE incident_id = ?`,
    )
    .get(incidentId);
  if (raw === undefined) return undefined;
  const r = leaseRow.parse(raw);
  return { owner: r.owner, host: r.owner_host, pid: r.owner_pid, expiresAtMs: r.expires_at_ms };
}

/** Whether `options.owner` may take a lease that `holder` has. Pure. */
export function mayTake(
  holder: LeaseHolder | undefined,
  options: LeaseOptions,
  nowMs: number,
): boolean {
  if (holder === undefined || holder.owner === options.owner.id) return true;
  if (holder.expiresAtMs <= nowMs) return true;
  const isAlive = options.isAlive ?? pidAlive;
  return holder.host === options.owner.host && holder.pid !== options.owner.pid
    ? !isAlive(holder.pid)
    : false;
}

/** Takes or renews the lease in one `BEGIN IMMEDIATE` transaction. False if another owner has it. */
export function acquireLease(
  db: Db,
  incidentId: number,
  options: LeaseOptions,
  nowMs: number,
  kind: WorkflowKind = INCIDENT_WORKFLOW,
): boolean {
  return inTransaction(db, () => {
    if (!mayTake(leaseHolder(db, incidentId, kind), options, nowMs)) return false;
    db.prepare(
      `INSERT INTO ${kind.leaseTable} (incident_id, owner, owner_host, owner_pid, expires_at_ms, updated_at)
       VALUES (:id, :owner, :host, :pid, :expires, :at)
       ON CONFLICT (incident_id) DO UPDATE SET owner = :owner, owner_host = :host, owner_pid = :pid,
         expires_at_ms = :expires, updated_at = :at`,
    ).run({
      id: incidentId,
      owner: options.owner.id,
      host: options.owner.host,
      pid: options.owner.pid,
      expires: nowMs + options.ttlMs,
      at: new Date(nowMs).toISOString(),
    });
    return true;
  });
}

/** Extends our own lease; false if we no longer hold it. */
export function renewLease(
  db: Db,
  incidentId: number,
  options: LeaseOptions,
  nowMs: number,
  kind: WorkflowKind = INCIDENT_WORKFLOW,
): boolean {
  const result = db
    .prepare(
      `UPDATE ${kind.leaseTable} SET expires_at_ms = ?, updated_at = ? WHERE incident_id = ? AND owner = ?`,
    )
    .run(nowMs + options.ttlMs, new Date(nowMs).toISOString(), incidentId, options.owner.id);
  return Number(result.changes) === 1;
}

/** Gives our lease back (only ours). */
export function releaseLease(
  db: Db,
  incidentId: number,
  owner: LeaseOwner,
  kind: WorkflowKind = INCIDENT_WORKFLOW,
): void {
  db.prepare(`DELETE FROM ${kind.leaseTable} WHERE incident_id = ? AND owner = ?`).run(
    incidentId,
    owner.id,
  );
}
