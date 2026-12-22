import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import type { RequestLogLine } from "@night-watch/shared";
import { inTransaction, type Db } from "../db/database.js";
import { getDecision } from "../db/decisions.js";
import { appendEvent } from "../db/events.js";
import type { LeaseOptions } from "../db/leases.js";
import { requireIncident } from "../db/incidents.js";
import { NIGHT_MS, sessionIdFor, type FixerConfig } from "./config.js";
import type { Exec } from "./exec.js";
import type { Git } from "./git.js";
import type { GitHub } from "./github.js";
import { cloneNodeModules, FIX_SCOPE, judge, type JudgeDeps, type JudgeVerdict } from "./judge.js";
import { acquireLock, groupAlive, pidAlive, readLockOwner, stopGroup } from "./lock.js";
import {
  finishStep,
  getStep,
  isFinal,
  listSteps,
  noteStep,
  requireFix,
  startStep,
  tirionRunsSince,
  updateFix,
  type Fix,
  type FixStatus,
} from "./store.js";
import { buildRetryTask, buildTask, type TaskInput } from "./task.js";
import { runTirion, vortexStatus, type TirionOptions, type TirionRun } from "./tirion.js";
import { weakSpotFor, type WeakSpot } from "./weak-spots.js";

/** Starts a Tirion run; production uses `runTirion`, tests may replace it. */
export type TirionRunner = typeof runTirion;

export interface FixerDeps {
  readonly db: Db;
  readonly config: FixerConfig;
  readonly exec: Exec;
  readonly git: Git;
  readonly github: GitHub;
  /** The URL of `config.gitRemote`, read once at start-up: fixes are pushed to exactly this URL. */
  readonly remoteUrl: string;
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
  /**
   * Aborted at shutdown: a running Tirion is stopped (its whole process group) and resumes after
   * restart, the quality-gate wait ends, and the fix workflow stops at the next step.
   */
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

/** The fix's own name for files beside its worktree (`<instance>-<incident>`). */
function fixName(fix: Fix): string {
  return basename(fix.worktree);
}

function lockPathFor(deps: FixerDeps, fix: Fix): string {
  return join(deps.config.fixesDir, ".locks", `${fixName(fix)}.lock`);
}

/** Git's settings hash taken when the fix's worktree was made, the baseline for every check. */
function configBaseline(deps: FixerDeps, fix: Fix): string | undefined {
  const sha = getStep(deps.db, fix.id, "worktree")?.detail.git_config_sha;
  return typeof sha === "string" ? sha : undefined;
}

/**
 * Before anything touches the fix: a Tirion run whose Night Watch process is gone (killed with
 * `kill -9`, the machine slept) may still be running in its own process group, because Omega's
 * LocalSandbox starts it as a group leader. Its group id is in the lock file and the step record;
 * when it is still alive it is stopped (SIGTERM, then SIGKILL) before a second run can start. A
 * lock whose owner process is alive means a run is going right now: refused.
 */
export async function stopLeftoverTirion(deps: FixerDeps, fix: Fix): Promise<void> {
  const owner = readLockOwner(lockPathFor(deps, fix));
  if (owner !== undefined && (deps.lockOwnerAlive ?? pidAlive)(owner.pid))
    throw new Error(
      `a Tirion run for incident ${String(fix.incidentId)} is already going (process ${String(owner.pid)})`,
    );
  const nowMs = deps.now();
  const groups = new Set<number>();
  if (owner?.pgid !== undefined && (owner.pgidUntilMs ?? Infinity) > nowMs) groups.add(owner.pgid);
  for (const step of listSteps(deps.db, fix.id)) {
    const { pgid, pgid_until_ms: until } = step.detail;
    if (step.kind === "tirion" && step.status === "starting" && typeof pgid === "number")
      if (typeof until !== "number" || until > nowMs) groups.add(pgid);
  }
  for (const pgid of groups) {
    if (!groupAlive(pgid)) continue;
    deps.log("a Tirion run left by a stopped process is still going; stopping it", {
      incident: fix.incidentId,
      pgid,
    });
    if (!(await stopGroup(pgid)))
      throw new Error(`the leftover Tirion process group ${String(pgid)} would not stop`);
  }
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
  await stopLeftoverTirion(deps, fix);
  const made = await ensureFixWorktree(deps, fix);
  if (made !== undefined) return made;
  const { config } = deps;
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
    fix = updateFix(
      deps.db,
      fix.id,
      { vortex: status.active ? "active" : `inactive: ${status.detail}` },
      deps.now(),
    );
  }
  if (fix.vortex?.startsWith("inactive") === true) {
    if (config.requireVortex)
      return endFix(
        deps,
        fix,
        "skipped",
        `Vortex (Tirion's SonarQube checks) is not ready, so Tirion did not run (${fix.vortex})`,
        "tirion",
      );
    deps.log("vortex not ready: Tirion runs without SonarQube checks", {
      incident: fix.incidentId,
    });
  }
  if (fix.status === "running") return fix;
  // No `fix_started` yet: that event means a Tirion process really started (`tirionAttempt`).
  return updateFix(deps.db, fix.id, { status: "running" }, deps.now());
}

/**
 * The fix's worktree: created (with its own copy of the dependencies) and recorded, or reused only
 * when its record says Night Watch made it. A record that says `done` is checked against the real
 * folder, and the worktree made again from the branch when it is gone. Returns the ended fix on
 * failure, otherwise undefined.
 */
async function ensureFixWorktree(deps: FixerDeps, fix: Fix): Promise<Fix | undefined> {
  const { config, git } = deps;
  const prior = getStep(deps.db, fix.id, "worktree");
  const step = startStep(
    deps.db,
    fix,
    "worktree",
    "worktree",
    { path: fix.worktree, branch: fix.branch },
    deps.now(),
  );
  try {
    if (step.status !== "done") {
      const made = await git.ensureWorktree(
        config.repoDir,
        fix.worktree,
        fix.branch,
        config.prBase,
        prior !== undefined,
      );
      const nodeModules = await cloneNodeModules(deps.exec, config.repoDir, fix.worktree);
      finishStep(
        deps.db,
        fix,
        "worktree",
        "done",
        {
          reused: made.reused,
          created_branch: made.createdBranch,
          node_modules: nodeModules,
          git_config_sha: await git.configHash(config.repoDir),
          remote_url: deps.remoteUrl,
        },
        deps.now(),
      );
    } else if (!(await git.worktreeOn(fix.worktree, fix.branch))) {
      deps.log("the fix worktree is gone; making it again from its branch", {
        incident: fix.incidentId,
      });
      await git.ensureWorktree(config.repoDir, fix.worktree, fix.branch, config.prBase, true);
      await cloneNodeModules(deps.exec, config.repoDir, fix.worktree);
      noteStep(deps.db, fix.id, "worktree", { recreated: true }, deps.now());
    }
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (step.status !== "done")
      finishStep(deps.db, fix, "worktree", "failed", { error: message }, deps.now());
    return endFix(deps, fix, "failed", `could not create the worktree: ${message}`);
  }
}

const STOPPED: Record<Exclude<TirionRun["outcome"], "succeeded">, string> = {
  asked: "Tirion stopped to ask a question (fail-on-ask), so the Fixer stopped",
  timed_out: "Tirion ran out of time, so the Fixer stopped",
  failed: "Tirion's run failed",
  cancelled: "Tirion was stopped at shutdown",
};

const CONFIG_CHANGED =
  "Tirion changed git's settings (.git/config) during its run, so the fix is not trusted";

/** The failure a finished-but-failed Tirion step recorded, for ending the fix after a crash. */
function failedRunSummary(detail: Record<string, unknown>): string {
  if (detail.git_config_changed === true) return CONFIG_CHANGED;
  const outcome = detail.outcome;
  const stopped =
    typeof outcome === "string" && outcome in STOPPED
      ? STOPPED[outcome as keyof typeof STOPPED]
      : STOPPED.failed;
  return typeof detail.detail === "string" && detail.detail !== ""
    ? `${stopped} (${detail.detail})`
    : stopped;
}

/** How a Tirion attempt ended: done, stopped at shutdown (resumes later), or the fix ended. */
export type AttemptResult = "ok" | "drained" | Fix;

/**
 * The caps, checked before every Tirion process starts (a run resumed after a crash counts too):
 * runs per night across all incidents and runs per incident. Returns the ended fix when a cap is
 * reached.
 */
function capReached(deps: FixerDeps, fix: Fix, attempt: number): Fix | undefined {
  const { config } = deps;
  if (fix.tirionRuns >= 1 + config.retries)
    return attempt === 1
      ? endFix(deps, fix, "failed", "no Tirion runs left for this incident", "tirion")
      : endFix(deps, fix, "rejected", "no Tirion runs left for this incident", "judge");
  if (tirionRunsSince(deps.db, deps.now() - NIGHT_MS) >= config.maxRunsPerNight)
    return endFix(
      deps,
      fix,
      attempt === 1 && fix.tirionRuns === 0 ? "skipped" : "rejected",
      `the nightly cap of ${String(config.maxRunsPerNight)} Tirion runs is reached`,
      "tirion",
    );
  return undefined;
}

/**
 * One Tirion run (attempt `n`) on the incident's worktree, recorded as `tirion-<n>`. A run already
 * done is not repeated; a run recorded as failed (a crash came before the fix was ended) ends the
 * fix instead of running again; a run a crash or a shutdown left `starting` reopens the same
 * Tirion session after any leftover Tirion process group is stopped. Every start is checked
 * against the caps. A run stopped at shutdown stays `starting` and returns "drained".
 */
export async function tirionAttempt(
  deps: FixerDeps,
  current: Fix,
  attempt: number,
  task: string,
): Promise<AttemptResult> {
  const key = `tirion-${String(attempt)}`;
  const existing = getStep(deps.db, current.id, key);
  if (existing?.status === "done") return "ok";
  const fix = requireFix(deps.db, current.id);
  if (existing?.status === "failed")
    return endFix(deps, fix, "failed", failedRunSummary(existing.detail), "tirion");
  if (deps.drain?.aborted === true) return "drained";
  await stopLeftoverTirion(deps, fix);
  const capped = capReached(deps, fix, attempt);
  if (capped !== undefined) return capped;
  const { config } = deps;
  const lock = acquireLock(lockPathFor(deps, fix), deps.lockOwnerAlive);
  if (lock === undefined)
    throw new Error(`a Tirion run for incident ${String(fix.incidentId)} is already going`);
  try {
    const baseline = configBaseline(deps, fix) ?? (await deps.git.configHash(config.repoDir));
    const tasksDir = join(config.fixesDir, ".tasks");
    mkdirSync(tasksDir, { recursive: true });
    const taskFile = join(tasksDir, `${fixName(fix)}-${String(attempt)}.md`);
    writeFileSync(taskFile, task);
    const sessionId = sessionIdFor(fix.branch);
    const resumed = existing !== undefined;
    inTransaction(deps.db, () => {
      startStep(deps.db, fix, key, "tirion", { task_file: taskFile, attempt, resumed }, deps.now());
      updateFix(deps.db, fix.id, { addTirionRun: true }, deps.now());
      // Only once the caps, the lock and Vortex let Tirion run, and once per fix (first run).
      if (attempt === 1 && !resumed) appendFixStarted(deps, fix);
    });
    deps.log("tirion starting", { incident: fix.incidentId, attempt, resumed });
    // Past this time the recorded group id is not trusted any more (ids get reused).
    const groupUntilMs =
      deps.now() + (config.timeoutSeconds + (deps.tirion.graceSeconds ?? 60) + 300) * 1000;
    const run = await (deps.runTirion ?? runTirion)(
      { ...deps.tirion, model: config.model, timeoutSeconds: config.timeoutSeconds },
      {
        worktree: fix.worktree,
        taskFile,
        incidentId: fix.incidentId,
        sessionId,
        ...(deps.drain === undefined ? {} : { signal: deps.drain }),
        onGroup: (pgid) => {
          lock.recordGroup(pgid, groupUntilMs);
          noteStep(deps.db, fix.id, key, { pgid, pgid_until_ms: groupUntilMs }, deps.now());
        },
      },
    );
    if (run.outcome === "cancelled") {
      noteStep(deps.db, fix.id, key, { cancelled: true }, deps.now());
      deps.log("tirion stopped at shutdown; the run resumes after restart", {
        incident: fix.incidentId,
        attempt,
      });
      return "drained";
    }
    const configChanged = (await deps.git.configHash(config.repoDir)) !== baseline;
    return recordRun(deps, fix, key, attempt, run, configChanged);
  } finally {
    lock.release();
  }
}

/** `fix_started`: Tirion's first process for this fix is starting now. */
function appendFixStarted(deps: FixerDeps, fix: Fix): void {
  appendEvent(
    deps.db,
    {
      type: "fix_started",
      incidentId: fix.incidentId,
      data: {
        fix_id: fix.id,
        branch: fix.branch,
        run_id: sessionIdFor(fix.branch),
        vortex: fix.vortex,
      },
    },
    deps.now(),
  );
}

/** Records a finished Tirion run (step, event and fix) in one transaction; ends a failed fix. */
function recordRun(
  deps: FixerDeps,
  fix: Fix,
  key: string,
  attempt: number,
  run: TirionRun,
  configChanged: boolean,
): AttemptResult {
  const nowMs = deps.now();
  const ok = run.outcome === "succeeded" && !configChanged;
  let summary = `Tirion finished attempt ${String(attempt)}`;
  if (configChanged) summary = CONFIG_CHANGED;
  else if (run.outcome !== "succeeded")
    summary = `${STOPPED[run.outcome]}${run.detail === "" ? "" : ` (${run.detail})`}`;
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
        git_config_changed: configChanged,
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
  return ok ? "ok" : endFix(deps, updated, "failed", summary, "tirion");
}

/** Step 2: Tirion's first run. */
export async function fixStep(deps: FixerDeps, fixId: number): Promise<Fix> {
  const fix = requireFix(deps.db, fixId);
  const spot = spotOf(fix);
  if (isFinal(fix.status) || spot === undefined) return fix;
  const result = await tirionAttempt(deps, fix, 1, buildTask(taskInput(deps, fix, spot)));
  return typeof result === "string" ? requireFix(deps.db, fixId) : result;
}

function verdictOf(detail: Record<string, unknown>): { passed: boolean; failure: string } {
  return {
    passed: detail.passed === true,
    failure: typeof detail.failure === "string" ? detail.failure : "",
  };
}

/**
 * Step 3: the Judge. First finishes any Tirion run a shutdown or crash cut off, then runs the
 * checks on attempt `n`; on a failure, gives Tirion the output once more (up to NW_FIXER_RETRIES)
 * in the same worktree and judges again; then gives up and records why.
 */
export async function judgeStep(deps: FixerDeps, fixId: number): Promise<Fix> {
  let fix = requireFix(deps.db, fixId);
  const spot = spotOf(fix);
  if (isFinal(fix.status) || spot === undefined) return fix;
  await stopLeftoverTirion(deps, fix);
  const attempts = 1 + deps.config.retries;
  for (let n = 1; n <= attempts; n += 1) {
    const before = n > 1 ? getStep(deps.db, fix.id, `judge-${String(n - 1)}`) : undefined;
    const task =
      n === 1
        ? buildTask(taskInput(deps, fix, spot))
        : buildRetryTask(
            taskInput(deps, fix, spot),
            before === undefined ? "" : verdictOf(before.detail).failure,
          );
    const ran = await tirionAttempt(deps, fix, n, task);
    if (ran === "drained") return requireFix(deps.db, fixId);
    if (ran !== "ok") return ran;
    const key = `judge-${String(n)}`;
    const judged = getStep(deps.db, fix.id, key);
    if (judged?.status === "done") return requireFix(deps.db, fixId);
    if (judged?.status === "failed") continue;
    if (deps.drain?.aborted === true) return requireFix(deps.db, fixId);
    startStep(deps.db, fix, key, "judge", { attempt: n }, deps.now());
    const verdict = await runJudge(deps, fix, spot, key);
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

/** A verdict with the commit and tree it judged. */
interface JudgedVerdict extends JudgeVerdict {
  readonly sha?: string;
  readonly tree?: string;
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
  verdict: JudgedVerdict,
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
        ...(verdict.sha === undefined ? {} : { sha: verdict.sha }),
        ...(verdict.tree === undefined ? {} : { tree: verdict.tree }),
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

/**
 * Judges exactly what would be committed: everything in the worktree becomes a commit on no branch,
 * which is checked out clean and detached in a folder of its own (with its own dependencies), so
 * no ignored or uncommitted file can change the result. The folder is removed afterwards.
 */
async function runJudge(
  deps: FixerDeps,
  fix: Fix,
  spot: WeakSpot,
  key: string,
): Promise<JudgedVerdict> {
  const { git, config } = deps;
  const checkout = join(config.fixesDir, ".judge", `${fixName(fix)}-${key}`);
  try {
    const changedFiles = await git.filesSince(fix.worktree, config.prBase);
    const ignoredFiles = await git.ignoredFiles(fix.worktree, FIX_SCOPE);
    const sha = await git.snapshot(
      fix.worktree,
      `Night Watch Judge snapshot for incident ${String(fix.incidentId)}`,
    );
    const tree = await git.treeOf(fix.worktree, sha);
    noteStep(deps.db, fix.id, key, { sha, tree }, deps.now());
    await git.addDetachedWorktree(config.repoDir, checkout, sha);
    const verdict = await judge(deps.judge, {
      repoDir: config.repoDir,
      checkout,
      spot,
      signals: requireIncident(deps.db, fix.incidentId).signals,
      rush: deps.rush,
      changedFiles,
      ignoredFiles,
    });
    return { ...verdict, sha, tree };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { passed: false, results: [], failure: `the Judge could not run: ${message}` };
  } finally {
    await git.removeWorktree(config.repoDir, checkout).catch(() => undefined);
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

/** Fails when git's settings changed since the fix's worktree was made (checked before publishing). */
export async function assertGitConfigUnchanged(deps: FixerDeps, fix: Fix): Promise<void> {
  const baseline = configBaseline(deps, fix);
  if (baseline !== undefined && (await deps.git.configHash(deps.config.repoDir)) !== baseline)
    throw new Error("git's settings (.git/config) changed since the fix started");
}
