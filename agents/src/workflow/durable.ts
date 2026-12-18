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
import type { Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";
import {
  DEFAULT_LEASE_TTL_MS,
  acquireLease,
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

/** Omega's fail-closed refusal to run a journaled tool call whose outcome is unknown. */
export function isIndeterminate(output: unknown): boolean {
  // JSON.stringify(undefined) is undefined at run time, whatever its type says.
  return (
    output !== undefined && JSON.stringify(output).includes("external effect is indeterminate")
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
  /** Aborted at shutdown: running workflows stop at the next superstep and resume after restart. */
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
  const drain = spec.drain === undefined ? {} : { drain: spec.drain };
  const steps = kind.steps;
  const position = (checkpoint: AgentWorkflowCheckpoint | undefined): StepPosition =>
    positionIn(steps, checkpoint);

  /** A runner bound to one incident and one journal run id; checkpoints go to SQLite first. */
  function runnerFor(incidentId: number, journalRunId: string): AgentWorkflowRunner {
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
          saveCheckpoint(db, incidentId, event.workflowRunId, event.checkpoint, now(), kind);
          renewLease(db, incidentId, lease, now(), kind);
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
          await pause(pauseMs, spec.drain);
      },
    });
  }

  /** Records the run's end; a drained run (`waiting`) stays unfinished, to resume after restart. */
  function settle(incidentId: number, result: AgentWorkflowRunOutput): DurableRunResult {
    if (result.status === "succeeded")
      setWorkflowStatus(db, incidentId, "finished", now(), undefined, kind);
    else if (result.status !== "waiting")
      setWorkflowStatus(db, incidentId, "failed", now(), undefined, kind);
    return { incidentId, workflowRunId: result.id, status: result.status, output: result.output };
  }

  async function fresh(incidentId: number): Promise<DurableRunResult> {
    const row = beginWorkflowRun(db, incidentId, now(), kind);
    const result = await runnerFor(incidentId, row.journalRunId).run(workflow, {
      input: spec.input(incidentId),
      ...drain,
    });
    return settle(incidentId, result);
  }

  function resumeFrom(
    incidentId: number,
    checkpoint: AgentWorkflowCheckpoint,
    journalRunId: string,
    runId: string | null,
  ): Promise<AgentWorkflowRunOutput> {
    return runnerFor(incidentId, journalRunId).resume(
      workflow,
      { input: checkpoint.state.input ?? null, ...drain },
      { checkpoint, ...(runId === null ? {} : { runId }) },
    );
  }

  /**
   * After a kill inside a step that is not idempotent, the journal holds a `started` record and
   * Omega refuses to run it again. Night Watch's own records say what happened: settle them, then
   * run the step again under a fresh journal run id (it skips what is already settled).
   */
  async function afterIndeterminate(
    incidentId: number,
    row: WorkflowRow,
    checkpoint: AgentWorkflowCheckpoint,
  ): Promise<AgentWorkflowRunOutput> {
    const settled = await spec.reconcile(incidentId);
    const journalRunId = `${journalRunIdFor(incidentId, row.runNo, kind)}-r${randomUUID().slice(0, 8)}`;
    const step = position(checkpoint).step;
    appendEvent(
      db,
      {
        type: "workflow_step_indeterminate",
        incidentId,
        data: {
          workflow: kind.name,
          step,
          reconciled: settled,
          old_journal_run_id: row.journalRunId,
          new_journal_run_id: journalRunId,
        },
      },
      now(),
    );
    logger.info(
      `${spec.label(incidentId)}: the ${step} step was cut off mid-call; ` +
        `checked its records (${String(settled)} settled) and running it again safely`,
      { incident: incidentId, journal_run_id: journalRunId },
    );
    setWorkflowStatus(db, incidentId, "running", now(), journalRunId, kind);
    return resumeFrom(incidentId, checkpoint, journalRunId, row.workflowRunId);
  }

  async function resumeSaved(incidentId: number): Promise<DurableRunResult> {
    const row = getWorkflow(db, incidentId, kind);
    if (row?.status !== "running") return fresh(incidentId);
    const at = position(row.checkpoint);
    appendEvent(
      db,
      {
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
      },
      now(),
    );
    logger.info(
      `${spec.label(incidentId)}: picked up again from step ${String(at.index)} of ` +
        `${String(at.total)} (${at.step})`,
      { incident: incidentId, step: at.step },
    );
    const checkpoint = row.checkpoint;
    if (checkpoint === undefined) return fresh(incidentId);
    let result: AgentWorkflowRunOutput;
    try {
      result = await resumeFrom(incidentId, checkpoint, row.journalRunId, row.workflowRunId);
    } catch (error) {
      if (!(error instanceof WorkflowGraphChangedError)) throw error;
      // The workflow's steps changed since the checkpoint was saved: refuse it loudly, then start
      // over. Safe: every step checks Night Watch's records before it changes anything.
      appendEvent(
        db,
        {
          type: "workflow_resume_refused",
          incidentId,
          data: {
            workflow: kind.name,
            reason: error.code,
            checkpoint_id: error.checkpointId,
            step: at.step,
          },
        },
        now(),
      );
      logger.error(
        `${spec.label(incidentId)}: the saved checkpoint was made by a different workflow ` +
          "graph, so it can't be resumed; starting the workflow again from step 1",
        { incident: incidentId, code: error.code },
      );
      setWorkflowStatus(db, incidentId, "abandoned", now(), undefined, kind);
      return fresh(incidentId);
    }
    if (result.status === "failed" && isIndeterminate(result.output))
      result = await afterIndeterminate(incidentId, row, checkpoint);
    return settle(incidentId, result);
  }

  /** Runs `work` while holding the lease; `busy` when another process holds it. */
  async function leased(
    incidentId: number,
    work: () => Promise<DurableRunResult>,
  ): Promise<DurableRunResult> {
    if (!acquireLease(db, incidentId, lease, now(), kind)) {
      logger.info(`${spec.label(incidentId)}: another process is running it; skipped`, {
        incident: incidentId,
      });
      return busy(incidentId);
    }
    const renew = setInterval(
      () => {
        renewLease(db, incidentId, lease, now(), kind);
      },
      Math.max(1, Math.floor(lease.ttlMs / 3)),
    );
    renew.unref();
    try {
      return await work();
    } catch (error) {
      if (isOmegaRunInProgressError(error)) return busy(incidentId);
      setWorkflowStatus(db, incidentId, "failed", now(), undefined, kind);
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
    work: () => Promise<DurableRunResult>,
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
    run: (incidentId) => known(incidentId, () => fresh(incidentId)),
    resume: (incidentId) => known(incidentId, () => resumeSaved(incidentId)),
    unfinished: () => unfinishedWorkflows(db, kind).map((row) => row.incidentId),
  };
}
