import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowRunnerOptions,
} from "@future-agi/omega-core";
import type { StepDeps } from "./steps.js";
import { ANALYSE_TOOL, DECIDE_TOOL, RESPOND_TOOL, incidentTools } from "./tools.js";

export const INCIDENT_WORKFLOW_ID = "night-watch-incident";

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

export interface IncidentRunnerOptions {
  readonly deps: StepDeps;
  /** Awaited for every workflow event; phase 4 saves `workflow.checkpointed` events here. */
  readonly onEvent?: AgentWorkflowRunnerOptions["onEvent"];
  /**
   * The durable tool journal. Off for now: every tool step is idempotent through SQLite checks.
   * Phase 4 passes a journal store here.
   */
  readonly journal?: AgentWorkflowRunnerOptions["journal"];
}

export interface IncidentRunResult {
  readonly incidentId: number;
  readonly workflowRunId: string;
  readonly status: string;
  readonly output: unknown;
}

export interface IncidentRunner {
  readonly runner: AgentWorkflowRunner;
  readonly workflow: AgentWorkflow;
  run(incidentId: number): Promise<IncidentRunResult>;
}

/** The one place the workflow runner is built, so phase 4 can add checkpoints and resume here. */
export function createIncidentRunner(options: IncidentRunnerOptions): IncidentRunner {
  const tools = new ToolRegistry();
  for (const definition of incidentTools(options.deps)) tools.register(definition);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [],
    journal: options.journal ?? false,
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
  });
  const workflow = incidentWorkflow();
  return {
    runner,
    workflow,
    async run(incidentId) {
      const result = await runner.run(workflow, { input: { incident_id: incidentId } });
      return { incidentId, workflowRunId: result.id, status: result.status, output: result.output };
    },
  };
}
