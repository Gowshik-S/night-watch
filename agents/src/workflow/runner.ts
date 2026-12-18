import {
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
} from "@future-agi/omega-core";
import { getIncident } from "../db/incidents.js";
import { INCIDENT_WORKFLOW } from "../db/workflow-kinds.js";
import {
  checkpointLineIn,
  createDurableRunner,
  positionIn,
  type DurableOptions,
  type DurableRunResult,
  type DurableRunner,
  type StepPosition,
} from "./durable.js";
import type { StepDeps } from "./steps.js";
import { ANALYSE_TOOL, DECIDE_TOOL, RESPOND_TOOL, incidentTools } from "./tools.js";

export { isIndeterminate, type StepPosition } from "./durable.js";

export const INCIDENT_WORKFLOW_ID = "night-watch-incident";

/** The workflow's steps after the input, in order: what "step X of Y" counts. */
export const WORKFLOW_STEPS = INCIDENT_WORKFLOW.steps;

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

/** Where a checkpoint stands: the next step and its number. No checkpoint yet: step 1. Pure. */
export function stepPosition(checkpoint: AgentWorkflowCheckpoint | undefined): StepPosition {
  return positionIn(WORKFLOW_STEPS, checkpoint);
}

/** The 1-based number of a workflow step, or undefined for the input step. Pure. */
export function stepNumber(nodeId: string | undefined): number | undefined {
  const index = WORKFLOW_STEPS.findIndex((s) => s === nodeId);
  return index < 0 ? undefined : index + 1;
}

/** The run-log line for a saved checkpoint. Pure. */
export function checkpointLine(incidentId: number, checkpoint: AgentWorkflowCheckpoint): string {
  return checkpointLineIn(WORKFLOW_STEPS, `incident ${String(incidentId)}`, checkpoint);
}

export interface IncidentRunnerOptions extends DurableOptions {
  readonly deps: StepDeps;
  /** Demo only: the least time each step takes, so the plug can be pulled in the middle of one. */
  readonly stepDelayMs?: number;
}

export type IncidentRunResult = DurableRunResult;
export type IncidentRunner = DurableRunner;

/**
 * The incident workflow under phase 4's crash safety (see `createDurableRunner`). After a kill in
 * the middle of respond, the Responder settles every "starting" action with the shop first.
 */
export function createIncidentRunner(options: IncidentRunnerOptions): IncidentRunner {
  const { deps, stepDelayMs, ...durable } = options;
  return createDurableRunner({
    ...durable,
    db: deps.db,
    now: deps.now,
    kind: INCIDENT_WORKFLOW,
    workflow: incidentWorkflow(),
    tools: incidentTools(deps, stepDelayMs, durable.drain),
    // Only respond changes something outside; its fail-closed refusal is settled and resumed.
    externalSteps: ["respond"],
    label: (incidentId) => `incident ${String(incidentId)}`,
    input: (incidentId) => ({ incident_id: incidentId }),
    exists: (incidentId) => getIncident(deps.db, incidentId) !== undefined,
    reconcile: async () => (await deps.responder.reconcile()).length,
  });
}
