import { randomUUID } from "node:crypto";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  WorkflowGraphChangedError,
  isOmegaRunInProgressError,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowRunnerOptions,
  type OmegaDurableTaskJournalStore,
  type ToolDefinition,
} from "@future-agi/omega-core";
import {
  beginWorkflowRun,
  getWorkflow,
  journalRunIdFor,
  saveCheckpoint,
  setWorkflowStatus,
  unfinishedWorkflows,
  type WorkflowRow,
} from "../db/checkpoints.js";
import { inTransaction, type Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";
import {
  DEFAULT_LEASE_TTL_MS,
  acquireLease,
  holdsLease,
  processOwner,
  releaseLease,
  renewLease,
  type LeaseOptions,
} from "../db/leases.js";
import type { WorkflowKind } from "../db/workflow-kinds.js";
import { errorMessage, pause, silentLogger, type Logger } from "../log.js";

export interface StepPosition {
  /** The step that runs next. */
  readonly step: string;
  /** 1-based. */
  readonly index: number;
  readonly total: number;
}

/** Where a checkpoint stands among `steps`: the next step and its number. None yet: step 1. Pure. */
export function positionIn(
  steps: readonly string[],
  checkpoint: AgentWorkflowCheckpoint | undefined,
): StepPosition {
  const total = steps.length;
  const next = checkpoint?.nextNodeIds[0];
  const index = steps.findIndex((s) => s === next);
  if (index >= 0) return { step: steps[index] ?? "", index: index + 1, total };
  if (next === undefined && checkpoint !== undefined && checkpoint.completedNodeIds.length > 0)
    return { step: "finish", index: total, total };
  return { step: steps[0] ?? "", index: 1, total };
}

/** The run-log line for a saved checkpoint. Pure. */
export function checkpointLineIn(
  steps: readonly string[],
  label: string,
  checkpoint: AgentWorkflowCheckpoint,
): string {
  const at = positionIn(steps, checkpoint);
  return at.step === "finish"
    ? `${label}: checkpoint saved, every step done`
    : `${label}: checkpoint saved, next is step ${String(at.index)} of ${String(at.total)} (${at.step})`;
}

/**
 * Omega's refusal to run a journaled tool step again whose outcome is unknown. A copy of
 * `INDETERMINATE_JOURNAL_STEP` in `@future-agi/omega-core` (dist/runs.js; not exported), thrown by
 * dist/workflow-tool-node-journal.js. Anchored: only the journal's own message matches, not some
 * other text that happens to quote it.
 */
export const INDETERMINATE_JOURNAL_STEP =
  /^Durable tool step .+ is [a-z_]+; its external effect is indeterminate, so Omega will not execute it again\.$/s;

/**
 * Whether a run failed because Omega refused, fail-closed, to run a journaled step again: the
 * failed step's own error is Omega's message, and the step is one of `nodeIds` (when given). Pure.
 */
export function isIndeterminate(
  result: Pick<AgentWorkflowRunOutput, "status" | "steps"> | undefined,
  nodeIds?: readonly string[],
): boolean {
  if (result?.status !== "failed") return false;
  return result.steps.some(
    (step) =>
      step.status === "failed" &&
      (nodeIds === undefined || nodeIds.includes(step.nodeId)) &&
      step.error !== undefined &&
      INDETERMINATE_JOURNAL_STEP.test(step.error),
  );
}

/** What every durable workflow shares: checkpoints, journal, leases, drain and demo pauses. */
export interface DurableOptions {
  /** Awaited for every workflow event, after the checkpoint is saved. */
  readonly onEvent?: AgentWorkflowRunnerOptions["onEvent"];
  /**
   * The durable tool journal store (one journal run id per run is chosen here). `false` or absent:
   * none, and every tool step runs again on resume.
   */
  readonly journal?: OmegaDurableTaskJournalStore | false;
  /** Who owns the runs (default: this process, 30 s leases). */
  readonly lease?: LeaseOptions;
  /**
   * Aborted at shutdown: running workflows stop at the next superstep and resume after restart. A
   * run that loses its lease stops the same way (see `createDurableRunner`).
   */
  readonly drain?: AbortSignal;
  /** Demo only: a pause after each step's checkpoint, so the plug can be pulled between steps. */
  readonly stepPauseMs?: number;
  readonly logger?: Logger;
}

export interface DurableWorkflowSpec extends DurableOptions {
  readonly db: Db;
  readonly now: () => number;
  readonly kind: WorkflowKind;
  readonly workflow: AgentWorkflow;
  readonly tools: readonly ToolDefinition[];
  /** How log lines name one run, such as `incident 5`. */
  readonly label: (incidentId: number) => string;
  /** The workflow's input for a fresh run. */
  readonly input: (incidentId: number) => Record<string, number>;
  readonly exists: (incidentId: number) => boolean;
  /**
   * After a kill inside a step that is not idempotent, settles its external effects from Night
   * Watch's own `starting` records; returns how many it settled.
   */
  readonly reconcile: (incidentId: number) => Promise<number>;
  /**
   * The steps that change something outside and are not marked idempotent: only their fail-closed
   * refusal is settled with `reconcile` and resumed. Default: every step.
   */
  readonly externalSteps?: readonly string[];
}

export interface DurableRunResult {
  readonly incidentId: number;
  readonly workflowRunId: string;
  /** Omega's status, or `busy` when another process holds the lease. */
  readonly status: string;
  readonly output: unknown;
}

export interface DurableRunner {
  readonly workflow: AgentWorkflow;
  /** Runs a fresh workflow for the incident. */
  run(incidentId: number): Promise<DurableRunResult>;
  /** Continues the incident's workflow from its last saved checkpoint (a fresh run if none). */
  resume(incidentId: number): Promise<DurableRunResult>;
  /** Incidents whose workflow (of this kind) is unfinished, oldest first. */
  unfinished(): number[];
}

const busy = (incidentId: number): DurableRunResult => ({
  incidentId,
  workflowRunId: "",
  status: "busy",
  output: null,
});

/**
 * The one place durable workflows are run and resumed: checkpoints saved to SQLite in the awaited
 * event handler, Omega's durable tool journal, a lease per run, drain at shutdown, a fail-closed
 * step settled and resumed under a fresh journal run id, and a changed graph refused loudly.
 */
export function createDurableRunner(spec: DurableWorkflowSpec): DurableRunner {
  const { db, now, kind, workflow } = spec;
  const logger = spec.logger ?? silentLogger;
  const lease: LeaseOptions = spec.lease ?? {
    owner: processOwner(),
    ttlMs: DEFAULT_LEASE_TTL_MS,
  };
  const tools = new ToolRegistry();
  for (const definition of spec.tools) tools.register(definition);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  const steps = kind.steps;
  const owner = lease.owner.id;
  const position = (checkpoint: AgentWorkflowCheckpoint | undefined): StepPosition =>
    positionIn(steps, checkpoint);

  /** One leased run: `fence` aborts when the lease is lost, `drain` is it or the shutdown. */
  interface Run {
    readonly incidentId: number;
    readonly fence: AbortController;
    readonly drain: AbortSignal;
  }

  function newRun(incidentId: number): Run {
    const fence = new AbortController();
    const drain =
      spec.drain === undefined ? fence.signal : AbortSignal.any([spec.drain, fence.signal]);
    return { incidentId, fence, drain };
  }

  /**
   * The lease is gone (taken over after it expired while this process was paused): stop through the
   * drain path at the next checkpoint and write nothing more, the new owner carries on.
   */
  function loseLease(run: Run, why: string): void {
    if (run.fence.signal.aborted) return;
    logger.error(
      `${spec.label(run.incidentId)}: lost its lease (${why}); stopping without writing anything more`,
      { incident: run.incidentId },
    );
    run.fence.abort(new Error(`lease lost: ${why}`));
  }

  /** Appends a run event only while this process holds the lease (checked in the same transaction). */
  function fencedEvent(run: Run, event: Parameters<typeof appendEvent>[1]): boolean {
    const written = inTransaction(db, () => {
      if (run.fence.signal.aborted || !holdsLease(db, run.incidentId, owner, kind)) return false;
      appendEvent(db, event, now());
      return true;
    });
    if (!written) loseLease(run, `the ${event.type} event was refused`);
    return written;
  }

  /** Sets the workflow's status only while this process holds the lease. */
  function fencedStatus(
    run: Run,
    status: Parameters<typeof setWorkflowStatus>[2],
    journalRunId?: string,
  ): boolean {
    const written =
      !run.fence.signal.aborted &&
      setWorkflowStatus(db, run.incidentId, status, now(), journalRunId, kind, owner);
    if (!written) loseLease(run, `setting the status ${status} was refused`);
    return written;
  }

  /** A runner bound to one run and one journal run id; checkpoints go to SQLite first. */
  function runnerFor(run: Run, journalRunId: string): AgentWorkflowRunner {
    const { incidentId } = run;
    return new AgentWorkflowRunner({
      runtime,
      agents: [],
      superstepBudget: "per-invocation",
      journal:
        spec.journal === undefined || spec.journal === false
          ? false
          : { store: spec.journal, runId: journalRunId },
      onEvent: async (event) => {
        if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined) {
          const saved =
            !run.fence.signal.aborted &&
            saveCheckpoint(
              db,
              incidentId,
              event.workflowRunId,
              event.checkpoint,
              now(),
              kind,
              owner,
            );
          if (!saved) {
            loseLease(run, "its checkpoint write was refused");
            return;
          }
          if (!renewLease(db, incidentId, lease, now(), kind)) {
            loseLease(run, "renewing it failed");
            return;
          }
          if (event.checkpoint.phase === "after_superstep")
            logger.info(checkpointLineIn(steps, spec.label(incidentId), event.checkpoint));
        }
        if (event.kind === "workflow.step.started") {
          const at = steps.findIndex((s) => s === event.nodeId);
          if (at >= 0)
            logger.info(
              `${spec.label(incidentId)}: step ${String(at + 1)} of ${String(steps.length)} (${String(event.nodeId)}) started`,
            );
        }
        await spec.onEvent?.(event);
        const pauseMs = spec.stepPauseMs ?? 0;
        if (
          pauseMs > 0 &&
          event.kind === "workflow.checkpointed" &&
          event.checkpoint?.phase === "after_superstep" &&
          event.checkpoint.nextNodeIds.length > 0
        )
          await pause(pauseMs, run.drain);
      },
    });
  }

  /**
   * Records the run's end. A drained run (`waiting`) stays unfinished, to resume after restart, and
   * so does a step cut off by the shutdown (it fails once its grace is over): the next start runs
   * it again from the last checkpoint. A run that lost its lease writes nothing and is `busy`.
   */
  function settle(run: Run, result: AgentWorkflowRunOutput): DurableRunResult {
    const { incidentId } = run;
    if (run.fence.signal.aborted) return { ...busy(incidentId), workflowRunId: result.id };
    if (result.status === "succeeded") fencedStatus(run, "finished");
    else if (result.status !== "waiting" && spec.drain?.aborted === true) {
      logger.info(
        `${spec.label(incidentId)}: a step was cut off by the shutdown; it runs again after the restart`,
        { incident: incidentId, status: result.status },
      );
      return { incidentId, workflowRunId: result.id, status: "waiting", output: result.output };
    } else if (result.status !== "waiting") fencedStatus(run, "failed");
    return { incidentId, workflowRunId: result.id, status: result.status, output: result.output };
  }

  async function fresh(run: Run): Promise<DurableRunResult> {
    const row = beginWorkflowRun(db, run.incidentId, now(), kind);
    const result = await runnerFor(run, row.journalRunId).run(workflow, {
      input: spec.input(run.incidentId),
      drain: run.drain,
    });
    return settle(run, result);
  }

  function resumeFrom(
    run: Run,
    checkpoint: AgentWorkflowCheckpoint,
    journalRunId: string,
    runId: string | null,
  ): Promise<AgentWorkflowRunOutput> {
    return runnerFor(run, journalRunId).resume(
      workflow,
      { input: checkpoint.state.input ?? null, drain: run.drain },
      { checkpoint, ...(runId === null ? {} : { runId }) },
    );
  }

  /**
   * After a kill inside a step that is not idempotent, the journal holds a `started` record and
   * Omega refuses to run it again. Night Watch's own records say what happened: settle them, then
   * run the step again under a fresh journal run id (it skips what is already settled).
   */
  async function afterIndeterminate(
    run: Run,
    row: WorkflowRow,
    checkpoint: AgentWorkflowCheckpoint,
    failed: AgentWorkflowRunOutput,
  ): Promise<AgentWorkflowRunOutput> {
    const { incidentId } = run;
    const settled = await spec.reconcile(incidentId);
    const journalRunId = `${journalRunIdFor(incidentId, row.runNo, kind)}-r${randomUUID().slice(0, 8)}`;
    const step = position(checkpoint).step;
    const recorded = fencedEvent(run, {
      type: "workflow_step_indeterminate",
      incidentId,
      data: {
        workflow: kind.name,
        step,
        reconciled: settled,
        old_journal_run_id: row.journalRunId,
        new_journal_run_id: journalRunId,
      },
    });
    if (!recorded) return failed;
    logger.info(
      `${spec.label(incidentId)}: the ${step} step was cut off mid-call; ` +
        `checked its records (${String(settled)} settled) and running it again safely`,
      { incident: incidentId, journal_run_id: journalRunId },
    );
    if (!fencedStatus(run, "running", journalRunId)) return failed;
    return resumeFrom(run, checkpoint, journalRunId, row.workflowRunId);
  }

  async function resumeSaved(run: Run): Promise<DurableRunResult> {
    const { incidentId } = run;
    const row = getWorkflow(db, incidentId, kind);
    if (row?.status !== "running") return fresh(run);
    const at = position(row.checkpoint);
    const recorded = fencedEvent(run, {
      type: "incident_resumed",
      incidentId,
      data: {
        incident_id: incidentId,
        workflow: kind.name,
        step: at.step,
        step_index: at.index,
        total_steps: at.total,
        journal_run_id: row.journalRunId,
      },
    });
    if (!recorded) return busy(incidentId);
    logger.info(
      `${spec.label(incidentId)}: picked up again from step ${String(at.index)} of ` +
        `${String(at.total)} (${at.step})`,
      { incident: incidentId, step: at.step },
    );
    const checkpoint = row.checkpoint;
    if (checkpoint === undefined) return fresh(run);
    let result: AgentWorkflowRunOutput;
    try {
      result = await resumeFrom(run, checkpoint, row.journalRunId, row.workflowRunId);
    } catch (error) {
      if (!(error instanceof WorkflowGraphChangedError)) throw error;
      // The workflow's steps changed since the checkpoint was saved: refuse it loudly, then start
      // over. Safe: every step checks Night Watch's records before it changes anything.
      const refused = fencedEvent(run, {
        type: "workflow_resume_refused",
        incidentId,
        data: {
          workflow: kind.name,
          reason: error.code,
          checkpoint_id: error.checkpointId,
          step: at.step,
        },
      });
      if (!refused) return busy(incidentId);
      logger.error(
        `${spec.label(incidentId)}: the saved checkpoint was made by a different workflow ` +
          "graph, so it can't be resumed; starting the workflow again from step 1",
        { incident: incidentId, code: error.code },
      );
      if (!fencedStatus(run, "abandoned")) return busy(incidentId);
      return fresh(run);
    }
    if (!run.fence.signal.aborted && isIndeterminate(result, spec.externalSteps))
      result = await afterIndeterminate(run, row, checkpoint, result);
    return settle(run, result);
  }

  /** Runs `work` while holding the lease; `busy` when another process holds it. */
  async function leased(
    incidentId: number,
    work: (run: Run) => Promise<DurableRunResult>,
  ): Promise<DurableRunResult> {
    if (!acquireLease(db, incidentId, lease, now(), kind)) {
      logger.info(`${spec.label(incidentId)}: another process is running it; skipped`, {
        incident: incidentId,
      });
      return busy(incidentId);
    }
    const run = newRun(incidentId);
    const renew = setInterval(
      () => {
        if (!renewLease(db, incidentId, lease, now(), kind)) loseLease(run, "renewing it failed");
      },
      Math.max(1, Math.floor(lease.ttlMs / 3)),
    );
    renew.unref();
    try {
      return await work(run);
    } catch (error) {
      if (isOmegaRunInProgressError(error) || run.fence.signal.aborted) return busy(incidentId);
      fencedStatus(run, "failed");
      throw new Error(`${spec.label(incidentId)} workflow: ${errorMessage(error)}`, {
        cause: error,
      });
    } finally {
      clearInterval(renew);
      releaseLease(db, incidentId, lease.owner, kind);
    }
  }

  /** An unknown incident fails like a failed run, without touching the workflow tables. */
  function known(
    incidentId: number,
    work: (run: Run) => Promise<DurableRunResult>,
  ): Promise<DurableRunResult> {
    if (spec.exists(incidentId)) return leased(incidentId, work);
    return Promise.resolve({
      incidentId,
      workflowRunId: "",
      status: "failed",
      output: { error: `incident ${String(incidentId)} does not exist` },
    });
  }

  return {
    workflow,
    run: (incidentId) => known(incidentId, fresh),
    resume: (incidentId) => known(incidentId, resumeSaved),
    unfinished: () => unfinishedWorkflows(db, kind).map((row) => row.incidentId),
  };
}
