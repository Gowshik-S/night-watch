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
  z.object({ number: z.number(), url: z.string(), state: z.string() }).loose(),
);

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

/**
 * What the PR checks say about the quality gate: the check named `sonarCheck` decides it. When
 * every check has finished and none is the SonarQube one, SonarQube is not configured.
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

/** The GitHub CLI calls the Judge makes. There is deliberately no merge call. */
export class GitHub {
  constructor(
    private readonly exec: Exec,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly ghCommand = "gh",
  ) {}

  private async gh(cwd: string, args: readonly string[]) {
    return this.exec(this.ghCommand, args, { cwd, env: this.env, timeoutMs: 120_000 });
  }

  /** The pull request for `branch`, open or not, if there is one. */
  async findPr(cwd: string, branch: string): Promise<PullRequest | undefined> {
    const result = await this.gh(cwd, [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "all",
      "--json",
      "number,url,state",
    ]);
    if (result.exitCode !== 0) throw new Error(`gh pr list failed: ${tail(result.stderr, 1000)}`);
    const prs = prList.parse(JSON.parse(result.stdout || "[]"));
    return prs.find((p) => p.state.toUpperCase() === "OPEN") ?? prs[0];
  }

  async createPr(
    cwd: string,
    options: { base: string; branch: string; title: string; bodyFile: string },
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
    const found = await this.findPr(cwd, options.branch);
    if (found !== undefined) return found;
    const url = result.stdout.trim().split("\n").pop() ?? "";
    return { number: Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0), url, state: "OPEN" };
  }

  /** The PR's checks; an empty list while none has been reported yet. */
  async checks(cwd: string, branch: string): Promise<PrCheck[]> {
    const result = await this.gh(cwd, ["pr", "checks", branch, "--json", "name,state,bucket,link"]);
    // `gh pr checks` exits 8 while checks are pending, and 1 with "no checks reported".
    if (result.stdout.trim().startsWith("[")) return checkList.parse(JSON.parse(result.stdout));
    if (/no checks/i.test(result.stderr) || result.exitCode === 0) return [];
    throw new Error(`gh pr checks failed: ${tail(result.stderr, 1000)}`);
  }
}
