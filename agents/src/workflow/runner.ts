import { randomUUID } from "node:crypto";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  WorkflowGraphChangedError,
  defineWorkflow,
  inputStep,
  isOmegaRunInProgressError,
  outputStep,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowRunnerOptions,
  type OmegaDurableTaskJournalStore,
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
import { appendEvent } from "../db/events.js";
import { getIncident } from "../db/incidents.js";
import {
  DEFAULT_LEASE_TTL_MS,
  acquireLease,
  processOwner,
  releaseLease,
  renewLease,
  type LeaseOptions,
} from "../db/leases.js";
import { errorMessage, pause, silentLogger, type Logger } from "../log.js";
import type { StepDeps } from "./steps.js";
import { ANALYSE_TOOL, DECIDE_TOOL, RESPOND_TOOL, incidentTools } from "./tools.js";

export const INCIDENT_WORKFLOW_ID = "night-watch-incident";

/** The workflow's steps after the input, in order: what "step X of Y" counts. */
export const WORKFLOW_STEPS = ["analyse", "decide", "respond", "output"] as const;

/**
 * One workflow per incident: input -> analyse -> decide -> respond -> output, one step per
 * superstep, so a checkpoint is taken after each.
 */
export function incidentWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: INCIDENT_WORKFLOW_ID,
    name: "Night Watch incident",
    steps: [
      inputStep(),
      toolStep("analyse", ANALYSE_TOOL, { arguments: { incident_id: "{{input.incident_id}}" } }),
      toolStep("decide", DECIDE_TOOL, { arguments: { analysed: "{{nodes.analyse.content}}" } }),
      toolStep("respond", RESPOND_TOOL, {
        arguments: { decision_id: "{{nodes.decide.content.decision_id}}" },
      }),
      outputStep("output", { inputFrom: "nodes.respond.content" }),
    ],
  }).workflow;
}

export interface StepPosition {
  /** The step that runs next. */
  readonly step: string;
  /** 1-based. */
  readonly index: number;
  readonly total: number;
}

/** Where a checkpoint stands: the next step and its number. No checkpoint yet: step 1. Pure. */
export function stepPosition(checkpoint: AgentWorkflowCheckpoint | undefined): StepPosition {
  const total = WORKFLOW_STEPS.length;
  const next = checkpoint?.nextNodeIds[0];
  const index = WORKFLOW_STEPS.findIndex((s) => s === next);
  if (index >= 0) return { step: WORKFLOW_STEPS[index] ?? "analyse", index: index + 1, total };
  if (next === undefined && checkpoint !== undefined && checkpoint.completedNodeIds.length > 0)
    return { step: "finish", index: total, total };
  return { step: WORKFLOW_STEPS[0], index: 1, total };
}

/** The 1-based number of a workflow step, or undefined for the input step. Pure. */
export function stepNumber(nodeId: string | undefined): number | undefined {
  const index = WORKFLOW_STEPS.findIndex((s) => s === nodeId);
  return index < 0 ? undefined : index + 1;
}

/** The run-log line for a saved checkpoint. Pure. */
export function checkpointLine(incidentId: number, checkpoint: AgentWorkflowCheckpoint): string {
  const at = stepPosition(checkpoint);
  return at.step === "finish"
    ? `incident ${String(incidentId)}: checkpoint saved, every step done`
    : `incident ${String(incidentId)}: checkpoint saved, next is step ${String(at.index)} of ${String(at.total)} (${at.step})`;
}

/** Omega's fail-closed refusal to run a journaled tool call whose outcome is unknown. */
export function isIndeterminate(output: unknown): boolean {
  // JSON.stringify(undefined) is undefined at run time, whatever its type says.
  return (
    output !== undefined && JSON.stringify(output).includes("external effect is indeterminate")
  );
}

export interface IncidentRunnerOptions {
  readonly deps: StepDeps;
  /** Awaited for every workflow event, after the checkpoint is saved. */
  readonly onEvent?: AgentWorkflowRunnerOptions["onEvent"];
  /**
   * The durable tool journal store (one journal run id per incident run is chosen here). `false`
   * or absent: none, and every tool step runs again on resume.
   */
  readonly journal?: OmegaDurableTaskJournalStore | false;
  /** Who owns the incidents this runner runs (default: this process, 30 s leases). */
  readonly lease?: LeaseOptions;
  /** Aborted at shutdown: running workflows stop at the next superstep and resume after restart. */
  readonly drain?: AbortSignal;
  /** Demo only: a pause after each step's checkpoint, so the plug can be pulled between steps. */
  readonly stepPauseMs?: number;
  /** Demo only: the least time each step takes, so the plug can be pulled in the middle of one. */
  readonly stepDelayMs?: number;
  readonly logger?: Logger;
}

export interface IncidentRunResult {
  readonly incidentId: number;
  readonly workflowRunId: string;
  /** Omega's status, or `busy` when another process holds the incident's lease. */
  readonly status: string;
  readonly output: unknown;
}

export interface IncidentRunner {
  readonly workflow: AgentWorkflow;
  /** Runs a fresh workflow for the incident. */
  run(incidentId: number): Promise<IncidentRunResult>;
  /** Continues the incident's workflow from its last saved checkpoint (a fresh run if none). */
  resume(incidentId: number): Promise<IncidentRunResult>;
  /** Incidents whose workflow is unfinished, oldest first. */
  unfinished(): number[];
}

const busy = (incidentId: number): IncidentRunResult => ({
  incidentId,
  workflowRunId: "",
  status: "busy",
  output: null,
});

/** The one place incident workflows are run and resumed, with checkpoints, journal and leases. */
export function createIncidentRunner(options: IncidentRunnerOptions): IncidentRunner {
  const { deps } = options;
  const logger = options.logger ?? silentLogger;
  const lease: LeaseOptions = options.lease ?? {
    owner: processOwner(),
    ttlMs: DEFAULT_LEASE_TTL_MS,
  };
  const tools = new ToolRegistry();
  for (const definition of incidentTools(deps, options.stepDelayMs)) tools.register(definition);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  const workflow = incidentWorkflow();
  const drain = options.drain === undefined ? {} : { drain: options.drain };

  /** A runner bound to one incident and one journal run id; checkpoints go to SQLite first. */
  function runnerFor(incidentId: number, journalRunId: string): AgentWorkflowRunner {
    return new AgentWorkflowRunner({
      runtime,
      agents: [],
      superstepBudget: "per-invocation",
      journal:
        options.journal === undefined || options.journal === false
          ? false
          : {
              store: options.journal,
              runId: journalRunId,
            },
      onEvent: async (event) => {
        if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined) {
          saveCheckpoint(deps.db, incidentId, event.workflowRunId, event.checkpoint, deps.now());
          renewLease(deps.db, incidentId, lease, deps.now());
          if (event.checkpoint.phase === "after_superstep")
            logger.info(checkpointLine(incidentId, event.checkpoint));
        }
        if (event.kind === "workflow.step.started") {
          const at = stepNumber(event.nodeId);
          if (at !== undefined)
            logger.info(
              `incident ${String(incidentId)}: step ${String(at)} of ${String(WORKFLOW_STEPS.length)} (${String(event.nodeId)}) started`,
            );
        }
        await options.onEvent?.(event);
        const pauseMs = options.stepPauseMs ?? 0;
        if (
          pauseMs > 0 &&
          event.kind === "workflow.checkpointed" &&
          event.checkpoint?.phase === "after_superstep" &&
          event.checkpoint.nextNodeIds.length > 0
        )
          await pause(pauseMs, options.drain);
      },
    });
  }

  /** Records the run's end; a drained run (`waiting`) stays unfinished, to resume after restart. */
  function settle(incidentId: number, result: AgentWorkflowRunOutput): IncidentRunResult {
    if (result.status === "succeeded")
      setWorkflowStatus(deps.db, incidentId, "finished", deps.now());
    else if (result.status !== "waiting")
      setWorkflowStatus(deps.db, incidentId, "failed", deps.now());
    return { incidentId, workflowRunId: result.id, status: result.status, output: result.output };
  }

  async function fresh(incidentId: number): Promise<IncidentRunResult> {
    const row = beginWorkflowRun(deps.db, incidentId, deps.now());
    const result = await runnerFor(incidentId, row.journalRunId).run(workflow, {
      input: { incident_id: incidentId },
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
   * After a kill inside the respond step, the journal holds a `started` record and Omega refuses to
   * run it again. The Responder's own records say what happened: settle every "starting" action
   * with the shop, then run respond again under a fresh journal run id (it skips settled actions).
   */
  async function afterIndeterminate(
    incidentId: number,
    row: WorkflowRow,
    checkpoint: AgentWorkflowCheckpoint,
  ): Promise<AgentWorkflowRunOutput> {
    const settled = await deps.responder.reconcile();
    const journalRunId = `${journalRunIdFor(incidentId, row.runNo)}-r${randomUUID().slice(0, 8)}`;
    appendEvent(
      deps.db,
      {
        type: "workflow_step_indeterminate",
        incidentId,
        data: {
          step: stepPosition(checkpoint).step,
          reconciled: settled.length,
          old_journal_run_id: row.journalRunId,
          new_journal_run_id: journalRunId,
        },
      },
      deps.now(),
    );
    logger.info(
      `incident ${String(incidentId)}: the ${stepPosition(checkpoint).step} step was cut off mid-call; ` +
        `checked the shop (${String(settled.length)} actions settled) and running it again safely`,
      { incident: incidentId, journal_run_id: journalRunId },
    );
    setWorkflowStatus(deps.db, incidentId, "running", deps.now(), journalRunId);
    return resumeFrom(incidentId, checkpoint, journalRunId, row.workflowRunId);
  }

  async function resumeSaved(incidentId: number): Promise<IncidentRunResult> {
    const row = getWorkflow(deps.db, incidentId);
    if (row?.status !== "running") return fresh(incidentId);
    const position = stepPosition(row.checkpoint);
    appendEvent(
      deps.db,
      {
        type: "incident_resumed",
        incidentId,
        data: {
          incident_id: incidentId,
          step: position.step,
          step_index: position.index,
          total_steps: position.total,
          journal_run_id: row.journalRunId,
        },
      },
      deps.now(),
    );
    logger.info(
      `incident ${String(incidentId)}: picked up again from step ${String(position.index)} of ` +
        `${String(position.total)} (${position.step})`,
      { incident: incidentId, step: position.step },
    );
    const checkpoint = row.checkpoint;
    if (checkpoint === undefined) return fresh(incidentId);
    let result: AgentWorkflowRunOutput;
    try {
      result = await resumeFrom(incidentId, checkpoint, row.journalRunId, row.workflowRunId);
    } catch (error) {
      if (!(error instanceof WorkflowGraphChangedError)) throw error;
      // The workflow's steps changed since the checkpoint was saved: refuse it loudly, then start
      // over. Safe: decide reuses the recorded decision and respond skips settled action IDs.
      appendEvent(
        deps.db,
        {
          type: "workflow_resume_refused",
          incidentId,
          data: { reason: error.code, checkpoint_id: error.checkpointId, step: position.step },
        },
        deps.now(),
      );
      logger.error(
        `incident ${String(incidentId)}: the saved checkpoint was made by a different workflow ` +
          "graph, so it can't be resumed; starting the incident's workflow again from step 1",
        { incident: incidentId, code: error.code },
      );
      setWorkflowStatus(deps.db, incidentId, "abandoned", deps.now());
      return fresh(incidentId);
    }
    if (result.status === "failed" && isIndeterminate(result.output))
      result = await afterIndeterminate(incidentId, row, checkpoint);
    return settle(incidentId, result);
  }

  /** Runs `work` while holding the incident's lease; `busy` when another process holds it. */
  async function leased(
    incidentId: number,
    work: () => Promise<IncidentRunResult>,
  ): Promise<IncidentRunResult> {
    if (!acquireLease(deps.db, incidentId, lease, deps.now())) {
      logger.info(`incident ${String(incidentId)}: another process is running it; skipped`, {
        incident: incidentId,
      });
      return busy(incidentId);
    }
    const renew = setInterval(
      () => {
        renewLease(deps.db, incidentId, lease, deps.now());
      },
      Math.max(1, Math.floor(lease.ttlMs / 3)),
    );
    renew.unref();
    try {
      return await work();
    } catch (error) {
      if (isOmegaRunInProgressError(error)) return busy(incidentId);
      setWorkflowStatus(deps.db, incidentId, "failed", deps.now());
      throw new Error(`incident ${String(incidentId)} workflow: ${errorMessage(error)}`, {
        cause: error,
      });
    } finally {
      clearInterval(renew);
      releaseLease(deps.db, incidentId, lease.owner);
    }
  }

  /** An unknown incident fails like a failed run, without touching the workflow tables. */
  function known(
    incidentId: number,
    work: () => Promise<IncidentRunResult>,
  ): Promise<IncidentRunResult> {
    if (getIncident(deps.db, incidentId) !== undefined) return leased(incidentId, work);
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
    unfinished: () => unfinishedWorkflows(deps.db).map((row) => row.incidentId),
  };
}
