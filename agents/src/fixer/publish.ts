import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { inTransaction } from "../db/database.js";
import { appendEvent, type NewEvent } from "../db/events.js";
import {
  assertGitConfigUnchanged,
  endFix,
  judgeStep,
  passingVerdict,
  stopLeftoverTirion,
  type FixerDeps,
} from "./fixer.js";
import { CI_BEFORE_SCAN, classifyGateFailure, gateFromChecks, type GateResult } from "./github.js";
import { FIX_SCOPE, scopeCheck } from "./judge.js";
import {
  finishStep,
  getStep,
  listSteps,
  requireFix,
  startStep,
  updateFix,
  type Fix,
} from "./store.js";
import { weakSpotFor } from "./weak-spots.js";

export function commitMessage(fix: Fix): string {
  const spot = weakSpotFor(fix.weakness, fix.endpoint);
  return `Fix ${spot?.title ?? fix.weakness} found by Night Watch incident ${String(fix.incidentId)}`;
}

interface ResultRow {
  readonly name: string;
  readonly passed: boolean;
  readonly summary: string;
}

function resultRows(verdict: Record<string, unknown> | undefined): ResultRow[] {
  const rows = verdict?.results;
  if (!Array.isArray(rows)) return [];
  return rows.filter(
    (r): r is ResultRow => typeof r === "object" && r !== null && "name" in r && "summary" in r,
  );
}

/** The pull request's body: evidence, the Judge's results and the replays, all as plain numbers. */
export function prBody(deps: FixerDeps, fix: Fix): string {
  const spot = weakSpotFor(fix.weakness, fix.endpoint);
  const verdict = passingVerdict(deps, fix);
  const tirionRuns = listSteps(deps.db, fix.id).filter((s) => s.kind === "tirion");
  const rows = resultRows(verdict)
    .map(
      (r) =>
        `| ${r.name} | ${r.passed ? "passed" : "failed"} | ${r.summary.replaceAll("|", "/")} |`,
    )
    .join("\n");
  return `## Night Watch incident ${String(fix.incidentId)}

**Weak spot:** ${spot?.title ?? fix.weakness}

${spot?.description ?? ""}

## Judge (plain code)

| Check | Result | Detail |
|---|---|---|
${rows}

## Fixer

- Tirion runs: ${String(tirionRuns.length)}, session \`${fix.tirionSession ?? "unknown"}\`, cost ${
    fix.costUsd === null ? "unknown" : `$${fix.costUsd.toFixed(2)}`
  }
- SonarQube checks in Tirion (Vortex): ${fix.vortex ?? "not checked"}

Night Watch never merges. A person reviews and merges this pull request, or closes it.
`;
}

/**
 * Commit: exactly the tree the Judge checked. The scope is checked again right before committing,
 * and the staged tree must equal the judged one; a commit already on the branch (Tirion's own, or
 * one made before a crash) is reused only when its tree is the judged one too.
 */
async function commitStep(deps: FixerDeps, fix: Fix): Promise<Fix> {
  const step = startStep(deps.db, fix, "commit", "commit", {}, deps.now());
  if (step.status === "done") return fix;
  const { git, config } = deps;
  const judged = passingVerdict(deps, fix)?.tree;
  if (typeof judged !== "string") throw new Error("the passing Judge verdict names no tree");
  await assertGitConfigUnchanged(deps, fix);
  const scope = scopeCheck(
    await git.filesSince(fix.worktree, config.prBase),
    await git.ignoredFiles(fix.worktree, FIX_SCOPE),
  );
  if (!scope.passed) throw new Error(`scope check before committing: ${scope.summary}`);
  let sha: string;
  let reused = false;
  if ((await git.changedFiles(fix.worktree)).length > 0) {
    if ((await git.stagedTree(fix.worktree)) !== judged)
      throw new Error("the worktree changed after the Judge checked it");
    sha = await git.commitAll(fix.worktree, commitMessage(fix));
  } else if ((await git.commitsAhead(fix.worktree, config.prBase)) > 0) {
    sha = await git.head(fix.worktree);
    reused = true;
  } else throw new Error("nothing to commit on the fix branch");
  if ((await git.treeOf(fix.worktree, sha)) !== judged)
    throw new Error("the commit on the fix branch is not what the Judge checked");
  finishStep(deps.db, fix, "commit", "done", { sha, reused, tree: judged }, deps.now());
  return updateFix(deps.db, fix.id, { commitSha: sha }, deps.now());
}

/** Push to the remote URL recorded at start-up: skipped when it already has this commit. Never forced. */
async function pushStep(deps: FixerDeps, fix: Fix): Promise<string> {
  const url = deps.remoteUrl;
  const step = startStep(deps.db, fix, "push", "push", { remote_url: url }, deps.now());
  const { git } = deps;
  const head = await git.head(fix.worktree);
  if (step.status === "done") return head;
  const remote = await git.remoteHead(fix.worktree, url, fix.branch);
  if (remote !== head) await git.push(fix.worktree, url, fix.branch);
  finishStep(
    deps.db,
    fix,
    "push",
    "done",
    { sha: head, already_there: remote === head },
    deps.now(),
  );
  return head;
}

/**
 * Pull request: reused only when it is Night Watch's own (open, not from a fork, at the pushed
 * commit), so it is never opened twice and never confused with someone else's.
 */
async function prStep(deps: FixerDeps, fix: Fix, sha: string): Promise<Fix> {
  const step = startStep(deps.db, fix, "pr", "pr", { branch: fix.branch, sha }, deps.now());
  if (step.status === "done") return fix;
  const { github, config } = deps;
  let pr = await github.findPr(fix.worktree, fix.branch, sha);
  const reused = pr !== undefined;
  if (pr === undefined) {
    const dir = join(config.fixesDir, ".tasks");
    mkdirSync(dir, { recursive: true });
    const bodyFile = join(dir, `${basename(fix.worktree)}-pr.md`);
    writeFileSync(bodyFile, prBody(deps, fix));
    pr = await github.createPr(fix.worktree, {
      base: config.prBase,
      branch: fix.branch,
      sha,
      title: commitMessage(fix),
      bodyFile,
    });
  }
  const nowMs = deps.now();
  const opened = inTransaction(deps.db, () => {
    finishStep(deps.db, fix, "pr", "done", { url: pr.url, number: pr.number, reused }, nowMs);
    appendEvent(
      deps.db,
      {
        type: "pr_opened",
        incidentId: fix.incidentId,
        data: { fix_id: fix.id, url: pr.url, number: pr.number, branch: fix.branch, reused },
      },
      nowMs,
    );
    return updateFix(deps.db, fix.id, { prUrl: pr.url, status: "pr_open" }, nowMs);
  });
  deps.log("pull request open", { incident: fix.incidentId, url: pr.url, reused });
  return opened;
}

/**
 * Step 4: commit, push and open the pull request, each checked against the real world first. A
 * Judge (or Tirion run) a shutdown cut off is finished first.
 */
export async function publishStep(deps: FixerDeps, fixId: number): Promise<Fix> {
  let fix = requireFix(deps.db, fixId);
  if (fix.status !== "running" && fix.status !== "pr_open") return fix;
  if (getStep(deps.db, fix.id, "pr")?.status === "done") return fix;
  if (passingVerdict(deps, fix) === undefined) {
    fix = await judgeStep(deps, fixId);
    if (fix.status !== "running") return fix;
    if (passingVerdict(deps, fix) === undefined) {
      if (deps.drain?.aborted === true) return fix;
      return endFix(deps, fix, "rejected", "no passing Judge verdict", "judge");
    }
  }
  try {
    await stopLeftoverTirion(deps, fix);
    fix = await commitStep(deps, fix);
    const sha = await pushStep(deps, fix);
    return await prStep(deps, fix, sha);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const key of ["commit", "push", "pr"]) {
      if (getStep(deps.db, fix.id, key)?.status === "starting")
        finishStep(deps.db, fix, key, "failed", { error: message }, deps.now());
    }
    return endFix(
      deps,
      requireFix(deps.db, fixId),
      "failed",
      `publishing failed: ${message}`,
      "pr",
    );
  }
}

/** Waits `ms`, or less when the drain signal fires first. */
function pauseUnlessDrained(deps: FixerDeps, ms: number): Promise<unknown> {
  const { drain } = deps;
  if (drain === undefined) return deps.sleep(ms);
  if (drain.aborted) return Promise.resolve();
  return Promise.race([
    deps.sleep(ms),
    new Promise((resolve) => {
      drain.addEventListener("abort", resolve, { once: true });
    }),
  ]);
}

/**
 * Step 5: waits (bounded, polling) for the SonarQube check on the pull request and records the
 * quality gate. A failed gate ends the fix (`fix_failed`, stage `sonar`), and so does a failed CI
 * step before the scan, recorded as such (the gate never ran). A shutdown ends the wait
 * without recording anything, so the wait resumes after restart. Never merges, whatever the result.
 */
export async function gateStep(deps: FixerDeps, fixId: number): Promise<Fix> {
  const fix = requireFix(deps.db, fixId);
  if (fix.status !== "pr_open" || fix.qualityGate !== null) return fix;
  const { config } = deps;
  const prNumber = getStep(deps.db, fix.id, "pr")?.detail.number;
  startStep(deps.db, fix, "quality_gate", "quality_gate", { check: config.sonarCheck }, deps.now());
  let gate: GateResult = { state: "pending", detail: "not checked (NW_JUDGE_GATE_WAIT_SECONDS=0)" };
  const deadline = deps.now() + config.gateWaitSeconds * 1000;
  while (config.gateWaitSeconds > 0) {
    if (deps.drain?.aborted === true) {
      deps.log("quality gate wait stopped at shutdown; it resumes after restart", {
        incident: fix.incidentId,
      });
      return fix;
    }
    try {
      if (typeof prNumber !== "number") throw new Error("the pull request's number is unknown");
      const found = gateFromChecks(
        await deps.github.checks(config.repoDir, prNumber),
        config.sonarCheck,
      );
      if (found !== undefined) {
        gate = found;
        break;
      }
      gate = { state: "pending", detail: `no result within ${String(config.gateWaitSeconds)} s` };
    } catch (error) {
      gate = { state: "pending", detail: error instanceof Error ? error.message : String(error) };
    }
    if (deps.now() + config.gatePollSeconds * 1000 > deadline) break;
    await pauseUnlessDrained(deps, config.gatePollSeconds * 1000);
  }
  if (gate.state === "failed") gate = await failedStep(deps, gate);
  const label = `${gate.state}: ${gate.detail}`;
  const nowMs = deps.now();
  const gated = inTransaction(deps.db, () => {
    finishStep(
      deps.db,
      fix,
      "quality_gate",
      gate.state === "failed" || gate.state === "ci failed" ? "failed" : "done",
      { state: gate.state, detail: gate.detail, ...("step" in gate ? { step: gate.step } : {}) },
      nowMs,
    );
    appendEvent(deps.db, sonarGateEvent(fix, gate), nowMs);
    return updateFix(deps.db, fix.id, { qualityGate: label }, nowMs);
  });
  deps.log("quality gate", { incident: fix.incidentId, state: gate.state });
  const failure = gateFailure(gate, config.sonarCheck);
  return failure === undefined ? gated : endFix(deps, gated, "failed", failure, "sonar");
}

/**
 * Why a gate result fails the fix, for the night-shift log, the report and the dashboard: a CI step
 * before the scan (`CI_BEFORE_SCAN: <step>`, the gate never ran), the scan or gate itself, or a
 * failed check whose failed step is unknown; undefined when it does not fail the fix. Pure.
 */
export function gateFailure(gate: GateResult, sonarCheck: string): string | undefined {
  if (gate.state === "ci failed") return `${CI_BEFORE_SCAN}: ${gate.step}`.slice(0, 1500);
  if (gate.state !== "failed") return undefined;
  const what =
    gate.step === undefined
      ? `the "${sonarCheck}" check failed (which step is unknown)`
      : "the SonarQube quality gate failed";
  return `${what}: ${gate.detail}`.slice(0, 1500);
}

/**
 * Which step failed the SonarQube check's CI job: a step before the scan makes it `ci failed`. When
 * the steps cannot be read the check stays failed, and the detail says why.
 */
async function failedStep(
  deps: FixerDeps,
  gate: Extract<GateResult, { state: "failed" }>,
): Promise<GateResult> {
  try {
    return classifyGateFailure(gate, await deps.github.jobSteps(deps.config.repoDir, gate.link));
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { state: "failed", detail: `${gate.detail} (could not read which step failed: ${why})` };
  }
}

/**
 * The dashboard's `sonar_gate` event. Its statuses are passed, failed and pending; a gate that is
 * not configured on the pull request shows as pending, with `configured: false`. A check whose CI
 * job failed before the scan is `failed` with `ci_failed_step` (the gate never ran). Pure.
 */
export function sonarGateEvent(fix: Fix, gate: GateResult): NewEvent {
  const url = /https:\/\/\S+/.exec(gate.detail)?.[0];
  let status: "passed" | "failed" | "pending" = "pending";
  if (gate.state === "passed") status = "passed";
  else if (gate.state === "failed" || gate.state === "ci failed") status = "failed";
  return {
    type: "sonar_gate",
    incidentId: fix.incidentId,
    data: {
      fix_id: fix.id,
      status,
      configured: gate.state !== "not configured",
      detail: gate.detail.slice(0, 500),
      ...(gate.state === "ci failed" ? { ci_failed_step: gate.step.slice(0, 120) } : {}),
      ...(url === undefined ? {} : { url }),
    },
  };
}
