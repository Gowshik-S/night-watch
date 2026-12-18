import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inTransaction } from "../db/database.js";
import { appendEvent, type NewEvent } from "../db/events.js";
import { endFix, passingVerdict, type FixerDeps } from "./fixer.js";
import { gateFromChecks, type GateResult } from "./github.js";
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

/** Commit: reuses a commit already on the branch (Tirion's own, or one made before a crash). */
async function commitStep(deps: FixerDeps, fix: Fix): Promise<Fix> {
  const step = startStep(deps.db, fix, "commit", "commit", {}, deps.now());
  if (step.status === "done") return fix;
  const { git, config } = deps;
  let sha: string;
  let reused = false;
  if ((await git.changedFiles(fix.worktree)).length > 0)
    sha = await git.commitAll(fix.worktree, commitMessage(fix));
  else if ((await git.commitsAhead(fix.worktree, config.prBase)) > 0) {
    sha = await git.head(fix.worktree);
    reused = true;
  } else throw new Error("nothing to commit on the fix branch");
  finishStep(deps.db, fix, "commit", "done", { sha, reused }, deps.now());
  return updateFix(deps.db, fix.id, { commitSha: sha }, deps.now());
}

/** Push: skipped when the remote branch already has this commit. Never forced. */
async function pushStep(deps: FixerDeps, fix: Fix): Promise<void> {
  const step = startStep(
    deps.db,
    fix,
    "push",
    "push",
    { remote: deps.config.gitRemote },
    deps.now(),
  );
  if (step.status === "done") return;
  const { git, config } = deps;
  const head = await git.head(fix.worktree);
  const remote = await git.remoteHead(fix.worktree, config.gitRemote, fix.branch);
  if (remote !== head) await git.push(fix.worktree, config.gitRemote, fix.branch);
  finishStep(
    deps.db,
    fix,
    "push",
    "done",
    { sha: head, already_there: remote === head },
    deps.now(),
  );
}

/** Pull request: an existing one for the branch is reused, so it is never opened twice. */
async function prStep(deps: FixerDeps, fix: Fix): Promise<Fix> {
  const step = startStep(deps.db, fix, "pr", "pr", { branch: fix.branch }, deps.now());
  if (step.status === "done") return fix;
  const { github, config } = deps;
  let pr = await github.findPr(fix.worktree, fix.branch);
  const reused = pr !== undefined;
  if (pr === undefined) {
    const dir = join(config.fixesDir, ".tasks");
    mkdirSync(dir, { recursive: true });
    const bodyFile = join(dir, `incident-${String(fix.incidentId)}-pr.md`);
    writeFileSync(bodyFile, prBody(deps, fix));
    pr = await github.createPr(fix.worktree, {
      base: config.prBase,
      branch: fix.branch,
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

/** Step 4: commit, push and open the pull request, each checked against the real world first. */
export async function publishStep(deps: FixerDeps, fixId: number): Promise<Fix> {
  let fix = requireFix(deps.db, fixId);
  if (fix.status !== "running" && fix.status !== "pr_open") return fix;
  if (getStep(deps.db, fix.id, "pr")?.status === "done") return fix;
  if (passingVerdict(deps, fix) === undefined)
    return endFix(deps, fix, "rejected", "no passing Judge verdict", "judge");
  try {
    fix = await commitStep(deps, fix);
    await pushStep(deps, fix);
    return await prStep(deps, fix);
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

/**
 * Step 5: waits (bounded, polling) for the SonarQube check on the pull request and records the
 * quality gate. Never merges, whatever the result.
 */
export async function gateStep(deps: FixerDeps, fixId: number): Promise<Fix> {
  const fix = requireFix(deps.db, fixId);
  if (fix.status !== "pr_open" || fix.qualityGate !== null) return fix;
  const { config } = deps;
  startStep(deps.db, fix, "quality_gate", "quality_gate", { check: config.sonarCheck }, deps.now());
  let gate: GateResult = { state: "pending", detail: "not checked (NW_JUDGE_GATE_WAIT_SECONDS=0)" };
  const deadline = deps.now() + config.gateWaitSeconds * 1000;
  while (config.gateWaitSeconds > 0) {
    try {
      const found = gateFromChecks(
        await deps.github.checks(fix.worktree, fix.branch),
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
    await deps.sleep(config.gatePollSeconds * 1000);
  }
  const label = `${gate.state}: ${gate.detail}`;
  const nowMs = deps.now();
  const gated = inTransaction(deps.db, () => {
    finishStep(
      deps.db,
      fix,
      "quality_gate",
      gate.state === "failed" ? "failed" : "done",
      { state: gate.state, detail: gate.detail },
      nowMs,
    );
    appendEvent(deps.db, sonarGateEvent(fix, gate), nowMs);
    return updateFix(deps.db, fix.id, { qualityGate: label }, nowMs);
  });
  deps.log("quality gate", { incident: fix.incidentId, state: gate.state });
  return gated;
}

/**
 * The dashboard's `sonar_gate` event. Its statuses are passed, failed and pending; a gate that is
 * not configured on the pull request shows as pending, with `configured: false`. Pure.
 */
export function sonarGateEvent(fix: Fix, gate: GateResult): NewEvent {
  const url = /https:\/\/\S+/.exec(gate.detail)?.[0];
  return {
    type: "sonar_gate",
    incidentId: fix.incidentId,
    data: {
      fix_id: fix.id,
      status: gate.state === "not configured" ? "pending" : gate.state,
      configured: gate.state !== "not configured",
      detail: gate.detail.slice(0, 500),
      ...(url === undefined ? {} : { url }),
    },
  };
}
