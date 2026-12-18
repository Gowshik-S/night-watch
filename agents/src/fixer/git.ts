import { existsSync } from "node:fs";
import { tail, type Exec, type ExecResult } from "./exec.js";

/** Git commands for one repository. Every effect is checked against the real repository first. */
export class Git {
  constructor(
    private readonly exec: Exec,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly gitCommand = "git",
  ) {}

  private async run(cwd: string, args: readonly string[]): Promise<ExecResult> {
    return this.exec(this.gitCommand, args, { cwd, env: this.env, timeoutMs: 120_000 });
  }

  private async ok(cwd: string, args: readonly string[]): Promise<string> {
    const result = await this.run(cwd, args);
    if (result.exitCode !== 0)
      throw new Error(
        `git ${args.join(" ")} failed: ${tail(result.stderr || result.stdout, 1000)}`,
      );
    return result.stdout.trim();
  }

  async topLevel(dir: string): Promise<string> {
    return this.ok(dir, ["rev-parse", "--show-toplevel"]);
  }

  async branchExists(repo: string, branch: string): Promise<boolean> {
    const result = await this.run(repo, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    return result.exitCode === 0;
  }

  async currentBranch(dir: string): Promise<string | undefined> {
    const result = await this.run(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  }

  /**
   * Creates the incident's worktree on its branch, or reuses it. Reuses an existing worktree on the
   * branch, attaches an existing branch, and only otherwise creates the branch from `base`.
   */
  async ensureWorktree(
    repo: string,
    path: string,
    branch: string,
    base: string,
  ): Promise<{ reused: boolean; createdBranch: boolean }> {
    if (existsSync(path)) {
      const current = await this.currentBranch(path);
      if (current !== branch)
        throw new Error(`${path} exists but is on ${current ?? "no branch"}, not ${branch}`);
      return { reused: true, createdBranch: false };
    }
    await this.ok(repo, ["worktree", "prune"]);
    if (await this.branchExists(repo, branch)) {
      await this.ok(repo, ["worktree", "add", path, branch]);
      return { reused: false, createdBranch: false };
    }
    await this.ok(repo, ["worktree", "add", "-b", branch, path, base]);
    return { reused: false, createdBranch: true };
  }

  /** Changed or new files (ignoring `node_modules`, which may be a symlink to the main one). */
  async changedFiles(dir: string): Promise<string[]> {
    const out = await this.ok(dir, ["status", "--porcelain", "--untracked-files=all"]);
    return out
      .split("\n")
      .map((line) => line.slice(3).trim())
      .filter(
        (file) => file !== "" && file !== "node_modules" && !file.startsWith("node_modules/"),
      );
  }

  /** Commits on HEAD that `base` does not have. */
  async commitsAhead(dir: string, base: string): Promise<number> {
    return Number(await this.ok(dir, ["rev-list", "--count", `${base}..HEAD`]));
  }

  async head(dir: string): Promise<string> {
    return this.ok(dir, ["rev-parse", "HEAD"]);
  }

  /** Files changed on the branch since `base`, committed or not. */
  async filesSince(dir: string, base: string): Promise<string[]> {
    const committed = await this.ok(dir, ["diff", "--name-only", `${base}...HEAD`]);
    const files = new Set(committed.split("\n").filter((f) => f !== ""));
    for (const file of await this.changedFiles(dir)) files.add(file);
    return [...files].sort();
  }

  /** Stages everything (`node_modules` is git-ignored) and commits it. */
  async commitAll(dir: string, message: string): Promise<string> {
    await this.ok(dir, ["add", "--all"]);
    await this.ok(dir, [
      "-c",
      "user.name=Night Watch",
      "-c",
      "user.email=night-watch@localhost",
      "commit",
      "-m",
      message,
    ]);
    return this.head(dir);
  }

  /** The remote branch's commit, or undefined when the remote has no such branch. */
  async remoteHead(dir: string, remote: string, branch: string): Promise<string | undefined> {
    const out = await this.ok(dir, ["ls-remote", remote, `refs/heads/${branch}`]);
    const sha = out.split(/\s+/)[0];
    return sha === undefined || sha === "" ? undefined : sha;
  }

  /** Pushes the branch by name (never with force, never to the base branch). */
  async push(dir: string, remote: string, branch: string): Promise<void> {
    await this.ok(dir, ["push", remote, `refs/heads/${branch}:refs/heads/${branch}`]);
  }
}
