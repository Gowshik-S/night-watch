import { z } from "zod";
import { tail, type Exec } from "./exec.js";

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: string;
}

/** The quality gate as recorded for the morning report. */
export type GateResult =
  | { readonly state: "passed"; readonly detail: string }
  | { readonly state: "failed"; readonly detail: string }
  | { readonly state: "pending"; readonly detail: string }
  | { readonly state: "not configured"; readonly detail: string };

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
      return { state: "failed", detail };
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

/**
 * The GitHub CLI calls the Judge makes, every one with `--repo` (the repository of the remote Night
 * Watch pushes to, never whatever the working folder's settings say). There is deliberately no
 * merge call.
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
}
