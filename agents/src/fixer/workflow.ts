import {
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { z } from "zod";
import { getWorkflow } from "../db/checkpoints.js";
import { FIX_WORKFLOW } from "../db/workflow-kinds.js";
import type { Logger } from "../log.js";
import { createDurableRunner, positionIn, type DurableRunner } from "../workflow/durable.js";
import { fixStep, judgeStep, prepareFix, type FixerDeps } from "./fixer.js";
import { gateStep, publishStep } from "./publish.js";
import { fixForIncident, listSteps, requireFix, type Fix } from "./store.js";

export const FIX_WORKFLOW_ID = "night-watch-fix";

/**
 * The fix workflow's steps. Those with an external effect (the worktree, the Tirion run, commit,
 * push and pull request) are not marked idempotent: after a kill in the middle of one, Omega's
 * durable journal fails closed and the runner resumes it under a fresh journal run id, where the
 * step checks its `fix_steps` records and the real world before redoing anything. The Judge is not
 * idempotent either: it may start Tirion's retry, and it commits a snapshot and adds a worktree.
 * The quality gate only reads, so it simply runs again.
 */
const STEPS = [
  {
    id: "prepare",
    tool: "nw_fix_prepare",
    run: prepareFix,
    idempotent: false,
    about: "worktree for the incident and Vortex status",
  },
  {
    id: "fix",
    tool: "nw_fix_tirion",
    run: fixStep,
    idempotent: false,
    about: "Tirion writes the fix and a test",
  },
  {
    id: "judge",
    tool: "nw_fix_judge",
    run: judgeStep,
    idempotent: false,
    about: "plain-code checks and replays, one retry",
  },
  {
    id: "pr",
    tool: "nw_fix_publish",
    run: publishStep,
    idempotent: false,
    about: "commit, push, pull request (never merge)",
  },
  {
    id: "sonar",
    tool: "nw_fix_gate",
    run: gateStep,
    idempotent: true,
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
      annotations: { idempotent: step.idempotent, destructive: false },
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
      outputStep("output", { inputFrom: "nodes.sonar.content" }),
    ],
  }).workflow;
}

export interface FixRunResult {
  readonly fixId: number;
  readonly status: string;
  /** The step a resumed run picked up from, when it resumed. */
  readonly resumedFrom?: string;
}

export interface FixWorkflowRunner {
  readonly workflow: AgentWorkflow;
  readonly durable: DurableRunner;
  /** Runs the fix, resuming from its last checkpoint when its workflow is unfinished. */
  run(fixId: number): Promise<FixRunResult>;
  /** Fixes whose workflow a crash or a drain left unfinished. */
  unfinished(): number[];
}

function fixLogger(deps: FixerDeps): Logger {
  return {
    info: (message, fields) => {
      deps.log(message, fields);
    },
    error: (message, fields) => {
      deps.log(message, fields);
    },
  };
}

/**
 * The fix workflow under phase 4's crash safety: checkpoints in `fix_workflow_checkpoints`, the
 * durable tool journal, a lease per incident in `fix_workflow_leases` and drain at shutdown.
 */
export function createFixRunner(deps: FixerDeps): FixWorkflowRunner {
  const workflow = fixWorkflow();
  const durable = createDurableRunner({
    db: deps.db,
    now: deps.now,
    kind: FIX_WORKFLOW,
    workflow,
    tools: fixTools(deps),
    label: (incidentId) => `fix for incident ${String(incidentId)}`,
    input: (incidentId) => ({ fix_id: fixForIncident(deps.db, incidentId)?.id ?? 0 }),
    exists: (incidentId) => fixForIncident(deps.db, incidentId) !== undefined,
    // Each step settles its own `starting` records against the real world when it runs again
    // (existing worktree, same Tirion session, commit on the branch, remote branch, open PR).
    reconcile: (incidentId) => {
      const fix = fixForIncident(deps.db, incidentId);
      const open = fix === undefined ? [] : listSteps(deps.db, fix.id);
      return Promise.resolve(open.filter((s) => s.status === "starting").length);
    },
    logger: fixLogger(deps),
    ...(deps.journal === undefined ? {} : { journal: deps.journal }),
    ...(deps.lease === undefined ? {} : { lease: deps.lease }),
    ...(deps.drain === undefined ? {} : { drain: deps.drain }),
  });
  let queue: Promise<unknown> = Promise.resolve();
  const runOne = async (fixId: number): Promise<FixRunResult> => {
    const { incidentId } = requireFix(deps.db, fixId);
    const row = getWorkflow(deps.db, incidentId, FIX_WORKFLOW);
    if (row?.status === "running") {
      const from = positionIn(FIX_WORKFLOW.steps, row.checkpoint).step;
      deps.log("fix workflow picked up again", { fix: fixId, step: from });
      const result = await durable.resume(incidentId);
      return { fixId, status: result.status, resumedFrom: from };
    }
    const result = await durable.run(incidentId);
    return { fixId, status: result.status };
  };
  return {
    workflow,
    durable,
    // One fix at a time: Tirion runs are expensive.
    run: (fixId) => {
      const next = queue.then(() => runOne(fixId));
      queue = next.catch(() => undefined);
      return next;
    },
    unfinished: () =>
      durable
        .unfinished()
        .map((incidentId) => fixForIncident(deps.db, incidentId)?.id)
        .filter((id): id is number => id !== undefined),
  };
}
