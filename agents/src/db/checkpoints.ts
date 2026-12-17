import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { z } from "zod";
import { inTransaction, type Db } from "./database.js";

/**
 * The latest checkpoint of each incident's workflow (Omega's "save checkpoints to your own store").
 * Omega knows where a workflow is; this table is where that knowledge survives a crash.
 */
export const WORKFLOW_STATUSES = ["running", "finished", "failed", "abandoned"] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export interface WorkflowRow {
  readonly incidentId: number;
  /** 1 for the incident's first workflow run, then one more for each fresh run. */
  readonly runNo: number;
  /** The durable tool journal's run id: stable across every resume of this run. */
  readonly journalRunId: string;
  /** Omega's id of the run (or resume) that saved the latest checkpoint. */
  readonly workflowRunId: string | null;
  readonly status: WorkflowStatus;
  readonly phase: string | null;
  readonly superstep: number | null;
  /** The step the checkpoint says runs next. */
  readonly nextStep: string | null;
  /** The latest resumable checkpoint (taken after a superstep, or while waiting). */
  readonly checkpoint: AgentWorkflowCheckpoint | undefined;
  readonly savedCount: number;
}

const row = z.object({
  incident_id: z.number(),
  run_no: z.number(),
  journal_run_id: z.string(),
  workflow_run_id: z.string().nullable(),
  status: z.enum(WORKFLOW_STATUSES),
  phase: z.string().nullable(),
  superstep: z.number().nullable(),
  next_step: z.string().nullable(),
  checkpoint: z.string().nullable(),
  saved_count: z.number(),
});

/** What we rely on in a stored checkpoint; the rest is Omega's and kept as is. */
const checkpointShape = z
  .object({
    id: z.string(),
    phase: z.enum(["after_superstep", "waiting", "failed", "finished"]),
    superstep: z.number(),
    nextNodeIds: z.array(z.string()),
    state: z.record(z.string(), z.unknown()),
  })
  .loose();

/** Parses a stored checkpoint; throws if it is not one. */
export function parseCheckpoint(text: string): AgentWorkflowCheckpoint {
  return checkpointShape.parse(JSON.parse(text)) as unknown as AgentWorkflowCheckpoint;
}

function toRow(raw: unknown): WorkflowRow {
  const r = row.parse(raw);
  return {
    incidentId: r.incident_id,
    runNo: r.run_no,
    journalRunId: r.journal_run_id,
    workflowRunId: r.workflow_run_id,
    status: r.status,
    phase: r.phase,
    superstep: r.superstep,
    nextStep: r.next_step,
    checkpoint: r.checkpoint === null ? undefined : parseCheckpoint(r.checkpoint),
    savedCount: r.saved_count,
  };
}

const SELECT = `SELECT incident_id, run_no, journal_run_id, workflow_run_id, status, phase, superstep,
  next_step, checkpoint, saved_count FROM workflow_checkpoints`;

/** The journal run id of an incident's nth workflow run. */
export function journalRunIdFor(incidentId: number, runNo: number): string {
  return `nw-incident-${String(incidentId)}-run-${String(runNo)}`;
}

export function getWorkflow(db: Db, incidentId: number): WorkflowRow | undefined {
  const raw = db.prepare(`${SELECT} WHERE incident_id = ?`).get(incidentId);
  return raw === undefined ? undefined : toRow(raw);
}

/** Workflows a restart must resume, oldest incident first. */
export function unfinishedWorkflows(db: Db): WorkflowRow[] {
  return db.prepare(`${SELECT} WHERE status = 'running' ORDER BY incident_id`).all().map(toRow);
}

/**
 * Starts a fresh workflow run for an incident: a new run number and journal run id, no checkpoint
 * yet. Written before the run starts, so a crash before its first checkpoint is still noticed.
 */
export function beginWorkflowRun(db: Db, incidentId: number, nowMs: number): WorkflowRow {
  return inTransaction(db, () => {
    const runNo = (getWorkflow(db, incidentId)?.runNo ?? 0) + 1;
    db.prepare(
      `INSERT INTO workflow_checkpoints (incident_id, run_no, journal_run_id, status, updated_at)
       VALUES (:id, :run, :journal, 'running', :at)
       ON CONFLICT (incident_id) DO UPDATE SET run_no = :run, journal_run_id = :journal,
         workflow_run_id = NULL, status = 'running', phase = NULL, superstep = NULL,
         next_step = NULL, checkpoint = NULL, saved_count = 0, updated_at = :at`,
    ).run({
      id: incidentId,
      run: runNo,
      journal: journalRunIdFor(incidentId, runNo),
      at: new Date(nowMs).toISOString(),
    });
    const saved = getWorkflow(db, incidentId);
    if (saved === undefined) throw new Error(`workflow row ${String(incidentId)} vanished`);
    return saved;
  });
}

/**
 * Saves one checkpoint in a single statement (atomic: a kill leaves the previous one whole).
 * Resumable checkpoints replace the stored one. `finished` marks the workflow finished; `failed`
 * only notes the phase: the runner decides what a failure means (an indeterminate step is settled
 * and resumed), so a kill while it decides still leaves the workflow to resume.
 */
export function saveCheckpoint(
  db: Db,
  incidentId: number,
  workflowRunId: string,
  checkpoint: AgentWorkflowCheckpoint,
  nowMs: number,
): void {
  const at = new Date(nowMs).toISOString();
  if (checkpoint.phase === "finished" || checkpoint.phase === "failed") {
    db.prepare(
      `UPDATE workflow_checkpoints SET status = CASE WHEN ? = 'finished' THEN 'finished' ELSE status END,
         phase = ?, workflow_run_id = ?, updated_at = ? WHERE incident_id = ?`,
    ).run(checkpoint.phase, checkpoint.phase, workflowRunId, at, incidentId);
    return;
  }
  db.prepare(
    `UPDATE workflow_checkpoints SET workflow_run_id = ?, phase = ?, superstep = ?, next_step = ?,
       checkpoint = ?, saved_count = saved_count + 1, updated_at = ?
     WHERE incident_id = ?`,
  ).run(
    workflowRunId,
    checkpoint.phase,
    checkpoint.superstep,
    checkpoint.nextNodeIds[0] ?? null,
    JSON.stringify(checkpoint),
    at,
    incidentId,
  );
}

/** Sets the status (and, when given, a new journal run id) of an incident's workflow. */
export function setWorkflowStatus(
  db: Db,
  incidentId: number,
  status: WorkflowStatus,
  nowMs: number,
  journalRunId?: string,
): void {
  db.prepare(
    `UPDATE workflow_checkpoints SET status = ?, journal_run_id = coalesce(?, journal_run_id),
       updated_at = ? WHERE incident_id = ?`,
  ).run(status, journalRunId ?? null, new Date(nowMs).toISOString(), incidentId);
}
