import { z } from "zod";
import { tail, type Exec } from "./exec.js";

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: string;
}

/**
 * The quality gate as recorded for the morning report. `failed` is a failed scan or gate (or a
 * failed check whose failed step could not be read); `ci failed` is the gate's CI job failing at a
 * step before the scan (`step`, such as `npm test`), so the gate never ran. `link` is the check's
 * page, which names its job.
 */
export type GateResult =
  | { readonly state: "passed"; readonly detail: string }
  | {
      readonly state: "failed";
      readonly detail: string;
      readonly link?: string;
      /** The failed scan or gate step, once the job's steps were read. */
      readonly step?: string;
    }
  | { readonly state: "ci failed"; readonly detail: string; readonly step: string }
  | { readonly state: "pending"; readonly detail: string }
  | { readonly state: "not configured"; readonly detail: string };

/** How a fix that failed at a CI step before the SonarQube scan is recorded, before the step. */
export const CI_BEFORE_SCAN = "CI checks failed before the SonarQube scan";

/** The CI step named in a fix's failure written with `CI_BEFORE_SCAN`, if it is one. Pure. */
export function ciFailedStepOf(failure: string | null | undefined): string | undefined {
  const prefix = `${CI_BEFORE_SCAN}: `;
  if (failure?.startsWith(prefix) !== true) return undefined;
  const step = failure.slice(prefix.length).split("\n")[0]?.trim() ?? "";
  return step === "" ? undefined : step;
}

const prList = z.array(
  z
    .object({
      number: z.number(),
      url: z.string(),
      state: z.string(),
      isCrossRepository: z.boolean().optional(),
      headRefOid: z.string().optional(),
    })
    .loose(),
);
export type ListedPr = z.infer<typeof prList>[number];

/**
 * The pull request Night Watch may reuse for its branch: open, from this repository (not a fork's
 * branch of the same name) and at exactly the commit it pushed. Pure.
 */
export function ownOpenPr(prs: readonly ListedPr[], sha: string): PullRequest | undefined {
  const pr = prs.find(
    (p) =>
      p.state.toUpperCase() === "OPEN" && p.isCrossRepository === false && p.headRefOid === sha,
  );
  return pr === undefined ? undefined : { number: pr.number, url: pr.url, state: pr.state };
}

/** Only what `gh` needs: PATH, HOME (its sign-in) and a GitHub token if one is set. Pure. */
export function ghEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "GH_TOKEN", "GITHUB_TOKEN", "TMPDIR", "LANG"])
    if (env[key] !== undefined) out[key] = env[key];
  return out;
}

const checkList = z.array(
  z
    .object({
      name: z.string(),
      state: z.string().optional(),
      bucket: z.string().optional(),
      link: z.string().optional(),
    })
    .loose(),
);
export type PrCheck = z.infer<typeof checkList>[number];

/** What `gh pr checks` reports for a check that did not run (a skipped job, a neutral result). */
const SKIPPED = ["skipping", "skipped", "neutral"];

/**
 * What the PR checks say about the quality gate: the check named `sonarCheck` (by default CI's
 * "SonarQube quality gate" job, which fails when the gate fails) decides it. When every check has
 * finished and none is the SonarQube one, or the SonarQube one was skipped (no SONAR_TOKEN),
 * SonarQube is not configured: never a pass.
 */
export function gateFromChecks(
  checks: readonly PrCheck[],
  sonarCheck: string,
): GateResult | undefined {
  const sonar = checks.find((c) => c.name.toLowerCase() === sonarCheck.toLowerCase());
  if (sonar !== undefined) {
    const bucket = (sonar.bucket ?? sonar.state ?? "").toLowerCase();
    const detail = `${sonar.name}: ${sonar.state ?? bucket}${sonar.link === undefined ? "" : ` ${sonar.link}`}`;
    if (bucket === "pass" || bucket === "success") return { state: "passed", detail };
    if (["fail", "failure", "error", "cancel", "cancelled", "action_required"].includes(bucket))
      return { state: "failed", detail, ...(sonar.link === undefined ? {} : { link: sonar.link }) };
    if (SKIPPED.includes(bucket))
      return { state: "not configured", detail: `${detail} (the check was skipped)` };
    return undefined;
  }
  const finished =
    checks.length > 0 &&
    checks.every(
      (c) =>
        !["pending", "queued", "in_progress"].includes((c.bucket ?? c.state ?? "").toLowerCase()),
    );
  return finished
    ? { state: "not configured", detail: `no "${sonarCheck}" check ran on the pull request` }
    : undefined;
}

const jobView = z
  .object({
    steps: z
      .array(
        z
          .object({
            name: z.string(),
            number: z.number(),
            conclusion: z.string().nullable().optional(),
          })
          .loose(),
      )
      .default([]),
  })
  .loose();
export type JobStep = z.infer<typeof jobView>["steps"][number];

/** The Actions job ID in a check's link (`.../actions/runs/<run>/job/<job>`). Pure. */
export function jobIdFromLink(link: string | undefined): string | undefined {
  return /\/actions\/runs\/\d+\/jobs?\/(\d+)(?:[/?#]|$)/.exec(link ?? "")?.[1];
}

const STEP_FAILED = ["failure", "cancelled", "timed_out"];
/** The gate job's steps that are the scan or the gate itself. */
const SCAN_STEP = /sonar|scan|quality gate/i;

/** A step's name as people say it: `Run npm test` is `npm test`. Pure. */
export function stepLabel(name: string): string {
  return name.replace(/^Run\s+/, "").trim();
}

/**
 * What a failed SonarQube check really means, from its job's steps: the first failed step is the
 * scan (or the gate), so the quality gate failed; or it is a step before the scan (`npm ci`, `npm
 * test`), so CI failed and the gate never ran. Without a failed step it stays a failed check, with
 * that said. Pure.
 */
export function classifyGateFailure(
  gate: Extract<GateResult, { state: "failed" }>,
  steps: readonly JobStep[],
): GateResult {
  const failed = [...steps]
    .sort((a, b) => a.number - b.number)
    .find((s) => STEP_FAILED.includes((s.conclusion ?? "").toLowerCase()));
  if (failed === undefined)
    return { state: "failed", detail: `${gate.detail} (no failed step was reported)` };
  const detail = `${gate.detail} (failed step: ${failed.name})`;
  if (SCAN_STEP.test(failed.name)) return { state: "failed", detail, step: stepLabel(failed.name) };
  return { state: "ci failed", detail, step: stepLabel(failed.name) };
}

/**
 * The GitHub CLI calls the Judge makes, every one naming the repository of the remote Night Watch
 * pushes to (with `--repo`, or in the path for `gh api`), never whatever the working folder's
 * settings say. There is deliberately no merge call.
 */
export class GitHub {
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly exec: Exec,
    private readonly repo: string,
    env: NodeJS.ProcessEnv = process.env,
    private readonly ghCommand = "gh",
  ) {
    this.env = ghEnv(env);
  }

  private async gh(cwd: string, args: readonly string[]) {
    return this.exec(this.ghCommand, [...args, "--repo", this.repo], {
      cwd,
      env: this.env,
      timeoutMs: 120_000,
    });
  }

  /** Night Watch's own open pull request for `branch` at commit `sha`, if there is one. */
  async findPr(cwd: string, branch: string, sha: string): Promise<PullRequest | undefined> {
    const result = await this.gh(cwd, [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "open",
      "--json",
      "number,url,state,isCrossRepository,headRefOid",
    ]);
    if (result.exitCode !== 0) throw new Error(`gh pr list failed: ${tail(result.stderr, 1000)}`);
    return ownOpenPr(prList.parse(JSON.parse(result.stdout || "[]")), sha);
  }

  async createPr(
    cwd: string,
    options: { base: string; branch: string; sha: string; title: string; bodyFile: string },
  ): Promise<PullRequest> {
    const result = await this.gh(cwd, [
      "pr",
      "create",
      "--base",
      options.base,
      "--head",
      options.branch,
      "--title",
      options.title,
      "--body-file",
      options.bodyFile,
    ]);
    if (result.exitCode !== 0) throw new Error(`gh pr create failed: ${tail(result.stderr, 1000)}`);
    const found = await this.findPr(cwd, options.branch, options.sha);
    if (found !== undefined) return found;
    const url = result.stdout.trim().split("\n").pop() ?? "";
    return { number: Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0), url, state: "OPEN" };
  }

  /** The checks of pull request `number`; an empty list while none has been reported yet. */
  async checks(cwd: string, number: number): Promise<PrCheck[]> {
    const result = await this.gh(cwd, [
      "pr",
      "checks",
      String(number),
      "--json",
      "name,state,bucket,link",
    ]);
    // `gh pr checks` exits 8 while checks are pending, and 1 with "no checks reported".
    if (result.stdout.trim().startsWith("[")) return checkList.parse(JSON.parse(result.stdout));
    if (/no checks/i.test(result.stderr) || result.exitCode === 0) return [];
    throw new Error(`gh pr checks failed: ${tail(result.stderr, 1000)}`);
  }

  /** The steps of the Actions job a check's `link` points at. */
  async jobSteps(cwd: string, link: string | undefined): Promise<JobStep[]> {
    const job = jobIdFromLink(link);
    if (job === undefined) throw new Error(`no Actions job in the check's link: ${link ?? "none"}`);
    const result = await this.exec(
      this.ghCommand,
      ["api", `repos/${this.repo}/actions/jobs/${job}`],
      { cwd, env: this.env, timeoutMs: 120_000 },
    );
    if (result.exitCode !== 0) throw new Error(`gh api failed: ${tail(result.stderr, 1000)}`);
    return jobView.parse(JSON.parse(result.stdout)).steps;
  }
}
