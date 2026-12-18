import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import type { RequestLogLine } from "@night-watch/shared";
import { inTransaction, type Db } from "../db/database.js";
import { getDecision } from "../db/decisions.js";
import { appendEvent } from "../db/events.js";
import type { LeaseOptions } from "../db/leases.js";
import { requireIncident } from "../db/incidents.js";
import { NIGHT_MS, type FixerConfig } from "./config.js";
import type { Exec } from "./exec.js";
import type { Git } from "./git.js";
import type { GitHub } from "./github.js";
import { judge, type JudgeDeps, type JudgeVerdict } from "./judge.js";
import { acquireLock } from "./lock.js";
import {
  finishStep,
  getStep,
  isFinal,
  requireFix,
  startStep,
  tirionRunsSince,
  updateFix,
  type Fix,
  type FixStatus,
} from "./store.js";
import { buildRetryTask, buildTask, type TaskInput } from "./task.js";
import {
  runTirion,
  sessionIdFor,
  vortexStatus,
  type TirionOptions,
  type TirionRun,
} from "./tirion.js";
import { weakSpotFor, type WeakSpot } from "./weak-spots.js";

/** Starts a Tirion run; production uses `runTirion`, tests may replace it. */
export type TirionRunner = typeof runTirion;

export interface FixerDeps {
  readonly db: Db;
  readonly config: FixerConfig;
  readonly exec: Exec;
  readonly git: Git;
  readonly github: GitHub;
  readonly tirion: Omit<TirionOptions, "model" | "timeoutSeconds">;
  readonly runTirion?: TirionRunner;
  readonly judge: JudgeDeps;
  /** The recorded student rush the Judge replays. */
  readonly rush: readonly RequestLogLine[];
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<unknown>;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  /** Whether a lock's owner process is still running (tests simulate a restarted process). */
  readonly lockOwnerAlive?: (pid: number) => boolean;
  /** Who owns fix workflows (default: this process, 30 s leases); main.ts shares the app's. */
  readonly lease?: LeaseOptions;
  /** Omega's durable tool journal; `false` or absent: none. main.ts shares the app's store. */
  readonly journal?: OmegaDurableTaskJournalStore | false;
  /** Aborted at shutdown: the fix workflow stops at the next step and resumes after restart. */
  readonly drain?: AbortSignal;
}

/** The dashboard's stages: the node a `fix_failed` turns red (the Fixer when absent). */
export type FixStage = "tirion" | "judge" | "sonar" | "pr";

/**
 * Ends a fix with a final status and its reason (recorded for the morning report), with one
 * `fix_failed` event (`reason`, `stage`, `status`) in the same transaction.
 */
export function endFix(
  deps: FixerDeps,
  fix: Fix,
  status: Exclude<FixStatus, "queued" | "running" | "pr_open">,
  failure: string,
  stage?: FixStage,
): Fix {
  const nowMs = deps.now();
  const ended = inTransaction(deps.db, () => {
    const updated = updateFix(deps.db, fix.id, { status, failure }, nowMs);
    appendEvent(
      deps.db,
      {
        type: "fix_failed",
        incidentId: fix.incidentId,
        data: {
          fix_id: fix.id,
          status,
          reason: failure,
          ...(stage === undefined ? {} : { stage }),
        },
      },
      nowMs,
    );
    return updated;
  });
  deps.log(`fix ${status}`, { incident: fix.incidentId, reason: failure });
  return ended;
}

function spotOf(fix: Fix): WeakSpot | undefined {
  return weakSpotFor(fix.weakness, fix.endpoint);
}

function taskInput(deps: FixerDeps, fix: Fix, spot: WeakSpot): TaskInput {
  const incident = requireIncident(deps.db, fix.incidentId);
  return {
    incidentId: fix.incidentId,
    spot,
    signals: incident.signals,
    verdictEvidence: getDecision(deps.db, fix.decisionId)?.analysis.evidence ?? "",
  };
}

/** Step 1: the incident's worktree (created or reused) and whether Vortex is ready. */
export async function prepareFix(deps: FixerDeps, fixId: number): Promise<Fix> {
  let fix = requireFix(deps.db, fixId);
  if (isFinal(fix.status)) return fix;
  if (spotOf(fix) === undefined)
    return endFix(
      deps,
      fix,
      "skipped",
      `no known weak spot for ${fix.weakness} on ${fix.endpoint ?? "?"}`,
    );
  const { config } = deps;
  const worktreeStep = startStep(
    deps.db,
    fix,
    "worktree",
    "worktree",
    { path: fix.worktree, branch: fix.branch },
    deps.now(),
  );
  if (worktreeStep.status !== "done") {
    try {
      const made = await deps.git.ensureWorktree(
        config.repoDir,
        fix.worktree,
        fix.branch,
        config.prBase,
      );
      finishStep(
        deps.db,
        fix,
        "worktree",
        "done",
        { reused: made.reused, created_branch: made.createdBranch },
        deps.now(),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      finishStep(deps.db, fix, "worktree", "failed", { error: message }, deps.now());
      return endFix(deps, fix, "failed", `could not create the worktree: ${message}`);
    }
  }
  const vortexStep = startStep(deps.db, fix, "vortex", "vortex", {}, deps.now());
  if (vortexStep.status !== "done") {
    const status = await vortexStatus(deps.exec, deps.tirion, fix.worktree);
    finishStep(
      deps.db,
      fix,
      "vortex",
      "done",
      { active: status.active, detail: status.detail },
      deps.now(),
    );
    if (!status.active)
      deps.log("vortex not ready: Tirion runs without SonarQube checks", {
        incident: fix.incidentId,
      });
    fix = updateFix(
      deps.db,
      fix.id,
      { vortex: status.active ? "active" : `inactive: ${status.detail}` },
      deps.now(),
    );
  }
  if (fix.status === "running") return fix;
  const nowMs = deps.now();
  return inTransaction(deps.db, () => {
    appendEvent(
      deps.db,
      {
        type: "fix_started",
        incidentId: fix.incidentId,
        data: {
          fix_id: fix.id,
          branch: fix.branch,
          run_id: sessionIdFor(fix.incidentId),
          vortex: fix.vortex,
        },
      },
      nowMs,
    );
    return updateFix(deps.db, fix.id, { status: "running" }, nowMs);
  });
}

const STOPPED: Record<Exclude<TirionRun["outcome"], "succeeded">, string> = {
  asked: "Tirion stopped to ask a question (fail-on-ask), so the Fixer stopped",
  timed_out: "Tirion ran out of time, so the Fixer stopped",
  failed: "Tirion's run failed",
};

/**
 * One Tirion run (attempt `n`) on the incident's worktree, recorded as `tirion-<n>`. A run already
 * done is not repeated; a run a crash left `starting` reopens the same Tirion session. Caps: runs
 * per night, runs per incident, and never two runs on one incident at once.
 * Returns undefined when the run succeeded, otherwise the ended fix.
 */
export async function tirionAttempt(
  deps: FixerDeps,
  fix: Fix,
  attempt: number,
  task: string,
): Promise<Fix | undefined> {
  const key = `tirion-${String(attempt)}`;
  const existing = getStep(deps.db, fix.id, key);
  if (existing?.status === "done") return undefined;
  const { config } = deps;
  if (existing === undefined) {
    if (attempt > 1 + config.retries)
      return endFix(deps, fix, "rejected", "no Tirion runs left for this incident", "judge");
    if (tirionRunsSince(deps.db, deps.now() - NIGHT_MS) >= config.maxRunsPerNight)
      return endFix(
        deps,
        fix,
        attempt === 1 ? "skipped" : "rejected",
        `the nightly cap of ${String(config.maxRunsPerNight)} Tirion runs is reached`,
        "tirion",
      );
  }
  const release = acquireLock(
    join(config.fixesDir, ".locks", `incident-${String(fix.incidentId)}.lock`),
    deps.lockOwnerAlive,
  );
  if (release === undefined)
    throw new Error(`a Tirion run for incident ${String(fix.incidentId)} is already going`);
  try {
    const tasksDir = join(config.fixesDir, ".tasks");
    mkdirSync(tasksDir, { recursive: true });
    const taskFile = join(tasksDir, `incident-${String(fix.incidentId)}-${String(attempt)}.md`);
    writeFileSync(taskFile, task);
    startStep(
      deps.db,
      fix,
      key,
      "tirion",
      { task_file: taskFile, attempt, resumed: existing !== undefined },
      deps.now(),
    );
    if (existing === undefined) updateFix(deps.db, fix.id, { addTirionRun: true }, deps.now());
    deps.log("tirion starting", {
      incident: fix.incidentId,
      attempt,
      resumed: existing !== undefined,
    });
    const run = await (deps.runTirion ?? runTirion)(
      { ...deps.tirion, model: config.model, timeoutSeconds: config.timeoutSeconds },
      { worktree: fix.worktree, taskFile, incidentId: fix.incidentId },
    );
    const nowMs = deps.now();
    const ok = run.outcome === "succeeded";
    const summary = ok
      ? `Tirion finished attempt ${String(attempt)}`
      : `${STOPPED[run.outcome]}${run.detail === "" ? "" : ` (${run.detail})`}`;
    const updated = inTransaction(deps.db, () => {
      finishStep(
        deps.db,
        fix,
        key,
        ok ? "done" : "failed",
        {
          outcome: run.outcome,
          session: run.sessionId,
          cost_usd: run.costUsd,
          detail: run.detail,
          exit_code: run.exitCode,
          duration_ms: run.durationMs,
        },
        nowMs,
      );
      appendEvent(
        deps.db,
        {
          type: "tirion_run_finished",
          incidentId: fix.incidentId,
          data: {
            fix_id: fix.id,
            ok,
            summary: summary.slice(0, 500),
            attempt,
            outcome: run.outcome,
            cost_usd: run.costUsd,
          },
        },
        nowMs,
      );
      return updateFix(
        deps.db,
        fix.id,
        {
          tirionSession: run.sessionId,
          tirionOutcome: run.outcome,
          ...(run.costUsd === null ? {} : { addCostUsd: run.costUsd }),
        },
        nowMs,
      );
    });
    if (ok) return undefined;
    return endFix(deps, updated, "failed", summary, "tirion");
  } finally {
    release();
  }
}

/** Step 2: Tirion's first run. */
export async function fixStep(deps: FixerDeps, fixId: number): Promise<Fix> {
  const fix = requireFix(deps.db, fixId);
  const spot = spotOf(fix);
  if (isFinal(fix.status) || spot === undefined) return fix;
  return (
    (await tirionAttempt(deps, fix, 1, buildTask(taskInput(deps, fix, spot)))) ??
    requireFix(deps.db, fixId)
  );
}

function verdictOf(detail: Record<string, unknown>): { passed: boolean; failure: string } {
  return {
    passed: detail.passed === true,
    failure: typeof detail.failure === "string" ? detail.failure : "",
  };
}

/**
 * Step 3: the Judge. Runs the checks on attempt `n`; on a failure, gives Tirion the output once more
 * (up to NW_FIXER_RETRIES) in the same worktree and judges again; then gives up and records why.
 */
export async function judgeStep(deps: FixerDeps, fixId: number): Promise<Fix> {
  let fix = requireFix(deps.db, fixId);
  const spot = spotOf(fix);
  if (isFinal(fix.status) || spot === undefined) return fix;
  const attempts = 1 + deps.config.retries;
  for (let n = 1; n <= attempts; n += 1) {
    if (n > 1) {
      const before = getStep(deps.db, fix.id, `judge-${String(n - 1)}`);
      const failure = before === undefined ? "" : verdictOf(before.detail).failure;
      const ended = await tirionAttempt(
        deps,
        fix,
        n,
        buildRetryTask(taskInput(deps, fix, spot), failure),
      );
      if (ended !== undefined) return ended;
    }
    const key = `judge-${String(n)}`;
    const judged = getStep(deps.db, fix.id, key);
    if (judged?.status === "done") return requireFix(deps.db, fixId);
    if (judged?.status === "failed") continue;
    startStep(deps.db, fix, key, "judge", { attempt: n }, deps.now());
    const verdict = await runJudge(deps, fix, spot);
    recordVerdict(deps, fix, key, n, verdict);
    deps.log("judge", { incident: fix.incidentId, attempt: n, passed: verdict.passed });
    if (verdict.passed) return requireFix(deps.db, fixId);
    fix = requireFix(deps.db, fixId);
  }
  const last = getStep(deps.db, fix.id, `judge-${String(attempts)}`);
  const failure = last === undefined ? "the Judge did not run" : verdictOf(last.detail).failure;
  return endFix(
    deps,
    fix,
    "rejected",
    `the Judge rejected the fix after ${String(attempts)} tries: ${failure.slice(0, 1500)}`,
    "judge",
  );
}

/**
 * The verdict of Judge attempt `n`: the step's outcome and one `judge_check` event per check (or one
 * for the Judge itself when it could not run), in one transaction.
 */
function recordVerdict(
  deps: FixerDeps,
  fix: Fix,
  key: string,
  attempt: number,
  verdict: JudgeVerdict,
): void {
  const nowMs = deps.now();
  const checks =
    verdict.results.length > 0
      ? verdict.results
      : [{ name: "judge", passed: verdict.passed, summary: verdict.failure ?? "" }];
  inTransaction(deps.db, () => {
    finishStep(
      deps.db,
      fix,
      key,
      verdict.passed ? "done" : "failed",
      {
        passed: verdict.passed,
        failure: verdict.failure ?? "",
        results: verdict.results.map((r) => ({ ...r })),
      },
      nowMs,
    );
    for (const check of checks)
      appendEvent(
        deps.db,
        {
          type: "judge_check",
          incidentId: fix.incidentId,
          data: {
            fix_id: fix.id,
            check: check.name,
            passed: check.passed,
            detail: check.summary.slice(0, 500),
            attempt,
          },
        },
        nowMs,
      );
  });
}

async function runJudge(deps: FixerDeps, fix: Fix, spot: WeakSpot): Promise<JudgeVerdict> {
  try {
    const changedFiles = await deps.git.filesSince(fix.worktree, deps.config.prBase);
    return await judge(deps.judge, {
      repoDir: deps.config.repoDir,
      worktree: fix.worktree,
      spot,
      signals: requireIncident(deps.db, fix.incidentId).signals,
      rush: deps.rush,
      changedFiles,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { passed: false, results: [], failure: `the Judge could not run: ${message}` };
  }
}

/** The last Judge verdict that passed, for the pull request. */
export function passingVerdict(deps: FixerDeps, fix: Fix): Record<string, unknown> | undefined {
  for (let n = 1 + deps.config.retries; n >= 1; n -= 1) {
    const step = getStep(deps.db, fix.id, `judge-${String(n)}`);
    if (step?.status === "done" && step.detail.passed === true) return step.detail;
  }
  return undefined;
}
