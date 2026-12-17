import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { z } from "zod";
import { fixStep, judgeStep, prepareFix, type FixerDeps } from "./fixer.js";
import { gateStep, publishStep } from "./publish.js";
import type { Fix } from "./store.js";

export const FIX_WORKFLOW_ID = "night-watch-fix";

const STEPS = [
  {
    id: "prepare",
    tool: "nw_fix_prepare",
    run: prepareFix,
    about: "worktree for the incident and Vortex status",
  },
  { id: "fix", tool: "nw_fix_tirion", run: fixStep, about: "Tirion writes the fix and a test" },
  {
    id: "judge",
    tool: "nw_fix_judge",
    run: judgeStep,
    about: "plain-code checks and replays, one retry",
  },
  {
    id: "publish",
    tool: "nw_fix_publish",
    run: publishStep,
    about: "commit, push, pull request (never merge)",
  },
  {
    id: "gate",
    tool: "nw_fix_gate",
    run: gateStep,
    about: "SonarQube quality gate on the pull request",
  },
] as const;

function summary(fix: Fix): Record<string, string | number | null> {
  return {
    fix_id: fix.id,
    incident_id: fix.incidentId,
    status: fix.status,
    pr_url: fix.prUrl,
    quality_gate: fix.qualityGate,
    failure: fix.failure,
  };
}

/** The Fixer and Judge as tools. Each is safe to run twice: it checks SQLite and the real world first. */
export function fixTools(deps: FixerDeps): ToolDefinition[] {
  return STEPS.map((step) =>
    tool({
      name: step.tool,
      description: `Night Watch ${step.id}: ${step.about}.`,
      schema: z.strictObject({ fix_id: z.int().positive() }),
      annotations: { idempotent: true },
      execute: async ({ fix_id }) => summary(await step.run(deps, fix_id)),
    }),
  );
}

/** One workflow per fix, one step per superstep, so a checkpoint is saved after each. */
export function fixWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: FIX_WORKFLOW_ID,
    name: "Night Watch fix",
    steps: [
      inputStep(),
      ...STEPS.map((step) =>
        toolStep(step.id, step.tool, { arguments: { fix_id: "{{input.fix_id}}" } }),
      ),
      outputStep("output", { inputFrom: "nodes.gate.content" }),
    ],
  }).workflow;
}

/** Checkpoints on disk, one file per fix, written atomically (temp file, then rename). */
export class CheckpointFiles {
  constructor(private readonly dir: string) {}

  private path(fixId: number): string {
    return join(this.dir, `fix-${String(fixId)}.json`);
  }

  save(fixId: number, checkpoint: AgentWorkflowCheckpoint): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.path(fixId)}.tmp`;
    writeFileSync(tmp, JSON.stringify(checkpoint));
    renameSync(tmp, this.path(fixId));
  }

  load(fixId: number): AgentWorkflowCheckpoint | undefined {
    const path = this.path(fixId);
    if (!existsSync(path)) return undefined;
    try {
      return JSON.parse(readFileSync(path, "utf8")) as AgentWorkflowCheckpoint;
    } catch {
      return undefined;
    }
  }
}

export interface FixRunResult {
  readonly fixId: number;
  readonly status: string;
  /** The step a resumed run picked up from, when it resumed. */
  readonly resumedFrom?: string;
}

export interface FixWorkflowRunner {
  readonly workflow: AgentWorkflow;
  readonly runner: AgentWorkflowRunner;
  /** Runs the fix, resuming from its last checkpoint when one exists. */
  run(fixId: number): Promise<FixRunResult>;
}

export function createFixRunner(deps: FixerDeps, checkpoints: CheckpointFiles): FixWorkflowRunner {
  const tools = new ToolRegistry();
  for (const definition of fixTools(deps)) tools.register(definition);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  const current = { fixId: 0 };
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [],
    journal: false,
    superstepBudget: "per-invocation",
    onEvent: (event) => {
      if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined)
        checkpoints.save(current.fixId, event.checkpoint);
    },
  });
  const workflow = fixWorkflow();
  let queue: Promise<unknown> = Promise.resolve();
  const runOne = async (fixId: number): Promise<FixRunResult> => {
    current.fixId = fixId;
    const saved = checkpoints.load(fixId);
    const input = { input: { fix_id: fixId } };
    if (saved?.phase === "after_superstep" && saved.nextNodeIds.length > 0) {
      const from = saved.nextNodeIds.join(", ");
      deps.log("fix workflow picked up again", { fix: fixId, step: from });
      const result = await runner.resume(workflow, input, { checkpoint: saved });
      return { fixId, status: result.status, resumedFrom: from };
    }
    const result = await runner.run(workflow, input);
    return { fixId, status: result.status };
  };
  return {
    workflow,
    runner,
    // One fix at a time: Tirion runs are expensive, and checkpoints belong to the current fix.
    run: (fixId) => {
      const next = queue.then(() => runOne(fixId));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}
