import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tail, type Exec, type ExecResult } from "./exec.js";

/**
 * Only what git needs: PATH, HOME (its own settings and credential helper), the SSH agent, the
 * temp folders and the commit identity. Never the Night Watch secrets (model keys, tokens). Pure.
 */
export function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = new Set(["PATH", "HOME", "SSH_AUTH_SOCK", "TMPDIR", "LANG"]);
  const identity = /^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)$/;
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && (keep.has(key) || identity.test(key))) out[key] = value;
  return out;
}

/**
 * Put before every git command: no hooks (a fix could have written one) and no fsmonitor program,
 * so no code from the repository runs inside git.
 */
export const SAFE_GIT_ARGS: readonly string[] = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
];

const IDENTITY = ["-c", "user.name=Night Watch", "-c", "user.email=night-watch@localhost"];

/**
 * Build output and dependencies, which a fix may leave behind without them counting as changes: a
 * `node_modules`, `dist` or `coverage` path part, or a `.tsbuildinfo` file.
 */
const GENERATED = /(?:(?:^|\/)(?:node_modules|dist|coverage)(?:\/|$))|(?:\.tsbuildinfo$)/;

/**
 * Orders file names by UTF-16 code units, the same on every machine and locale (`localeCompare`
 * would follow the host's collation), so lists and hashes built from them are reproducible.
 */
export function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export interface StatusEntry {
  /** The two-letter porcelain status (`??` untracked, `!!` ignored). */
  readonly code: string;
  readonly path: string;
}

/**
 * Parses `git status --porcelain=v1 -z --no-renames`: `XY path` entries ended by NUL. With
 * `--no-renames` every entry has exactly one path, so a rename shows as a deletion plus an
 * addition and cannot hide where a file went. Pure.
 */
export function parseStatusZ(out: string): StatusEntry[] {
  return out
    .split("\0")
    .filter((entry) => entry.length > 3)
    .map((entry) => ({ code: entry.slice(0, 2), path: entry.slice(3) }));
}

/** Git commands for one repository. Every effect is checked against the real repository first. */
export class Git {
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly exec: Exec,
    env: NodeJS.ProcessEnv = process.env,
    private readonly gitCommand = "git",
  ) {
    this.env = gitEnv(env);
  }

  private async run(cwd: string, args: readonly string[]): Promise<ExecResult> {
    return this.exec(this.gitCommand, [...SAFE_GIT_ARGS, ...args], {
      cwd,
      env: this.env,
      timeoutMs: 120_000,
    });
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

  /** Whether `path` is a worktree on `branch`. */
  async worktreeOn(path: string, branch: string): Promise<boolean> {
    return existsSync(path) && (await this.currentBranch(path)) === branch;
  }

  /**
   * Creates the incident's worktree on its branch, or reuses it. Only when `allowReuse` (Night
   * Watch's own records say it made them) is an existing worktree or branch reused; otherwise an
   * existing one is refused, because someone else (another database, a person) owns it.
   */
  async ensureWorktree(
    repo: string,
    path: string,
    branch: string,
    base: string,
    allowReuse: boolean,
  ): Promise<{ reused: boolean; createdBranch: boolean }> {
    if (existsSync(path)) {
      if (!allowReuse)
        throw new Error(`${path} already exists and no fix record says Night Watch made it`);
      const current = await this.currentBranch(path);
      if (current !== branch)
        throw new Error(`${path} exists but is on ${current ?? "no branch"}, not ${branch}`);
      return { reused: true, createdBranch: false };
    }
    await this.ok(repo, ["worktree", "prune"]);
    if (await this.branchExists(repo, branch)) {
      if (!allowReuse)
        throw new Error(
          `branch ${branch} already exists and no fix record says Night Watch made it`,
        );
      await this.ok(repo, ["worktree", "add", path, branch]);
      return { reused: false, createdBranch: false };
    }
    await this.ok(repo, ["worktree", "add", "-b", branch, path, base]);
    return { reused: false, createdBranch: true };
  }

  /** A clean detached checkout of `sha` at `path` (any old one there is removed first). */
  async addDetachedWorktree(repo: string, path: string, sha: string): Promise<void> {
    await this.removeWorktree(repo, path);
    await this.ok(repo, ["worktree", "add", "--detach", path, sha]);
  }

  /** Removes a worktree folder (with its ignored files) and forgets it. Safe to run twice. */
  async removeWorktree(repo: string, path: string): Promise<void> {
    rmSync(path, { recursive: true, force: true });
    await this.ok(repo, ["worktree", "prune"]);
  }

  private async status(dir: string): Promise<StatusEntry[]> {
    const result = await this.run(dir, [
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--ignored=matching",
    ]);
    if (result.exitCode !== 0)
      throw new Error(`git status failed: ${tail(result.stderr || result.stdout, 1000)}`);
    return parseStatusZ(result.stdout);
  }

  /** Changed, deleted or new files, never ignored ones (`node_modules` is git-ignored). */
  async changedFiles(dir: string): Promise<string[]> {
    return (await this.status(dir))
      .filter((entry) => entry.code !== "!!")
      .map((entry) => entry.path)
      .filter((file) => file !== "node_modules" && !file.startsWith("node_modules/"));
  }

  /**
   * Git-ignored files under `prefix`, except build output and dependencies: a fix's file there
   * would never be committed, so the Judge refuses it rather than judge something else.
   */
  async ignoredFiles(dir: string, prefix: string): Promise<string[]> {
    return (await this.status(dir))
      .filter((e) => e.code === "!!" && e.path.startsWith(prefix) && !GENERATED.test(e.path))
      .map((e) => e.path);
  }

  /** Commits on HEAD that `base` does not have. */
  async commitsAhead(dir: string, base: string): Promise<number> {
    return Number(await this.ok(dir, ["rev-list", "--count", `${base}..HEAD`]));
  }

  async head(dir: string): Promise<string> {
    return this.ok(dir, ["rev-parse", "HEAD"]);
  }

  /** The tree of a commit. */
  async treeOf(dir: string, rev: string): Promise<string> {
    return this.ok(dir, ["rev-parse", `${rev}^{tree}`]);
  }

  /** Files changed on the branch since `base`, committed or not, renames split into both paths. */
  async filesSince(dir: string, base: string): Promise<string[]> {
    const committed = await this.ok(dir, [
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      `${base}...HEAD`,
    ]);
    const files = new Set(committed.split("\0").filter((f) => f !== ""));
    for (const file of await this.changedFiles(dir)) files.add(file);
    return [...files].sort(byCodeUnit);
  }

  /** Stages everything (`node_modules` is git-ignored) and returns the tree it would commit. */
  async stagedTree(dir: string): Promise<string> {
    await this.ok(dir, ["add", "--all"]);
    return this.ok(dir, ["write-tree"]);
  }

  /** A commit of everything in the worktree on top of HEAD, on no branch (for the Judge). */
  async snapshot(dir: string, message: string): Promise<string> {
    const tree = await this.stagedTree(dir);
    return this.ok(dir, [...IDENTITY, "commit-tree", tree, "-p", "HEAD", "-m", message]);
  }

  /** Stages everything and commits it. */
  async commitAll(dir: string, message: string): Promise<string> {
    await this.ok(dir, ["add", "--all"]);
    await this.ok(dir, [...IDENTITY, "commit", "--no-verify", "-m", message]);
    return this.head(dir);
  }

  /** The URL a remote points at. */
  async remoteUrl(repo: string, remote: string): Promise<string> {
    return this.ok(repo, ["remote", "get-url", remote]);
  }

  /** The remote branch's commit at `url`, or undefined when there is no such branch. */
  async remoteHead(dir: string, url: string, branch: string): Promise<string | undefined> {
    const out = await this.ok(dir, ["ls-remote", url, `refs/heads/${branch}`]);
    const sha = out.split(/\s+/)[0];
    return sha === undefined || sha === "" ? undefined : sha;
  }

  /** Pushes the branch to that exact URL (never with force, never to the base branch). */
  async push(dir: string, url: string, branch: string): Promise<void> {
    await this.ok(dir, ["push", "--no-verify", url, `refs/heads/${branch}:refs/heads/${branch}`]);
  }

  /**
   * A hash of git's settings for the repository: its shared `config` and every `config.worktree`.
   * A Tirion run must not change them (a new hook path, ssh command or remote would run or send
   * code when Night Watch next calls git).
   */
  async configHash(repo: string): Promise<string> {
    const common = await this.ok(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const files = [join(common, "config"), join(common, "config.worktree")];
    const worktrees = join(common, "worktrees");
    if (existsSync(worktrees))
      for (const name of readdirSync(worktrees).sort(byCodeUnit))
        files.push(join(worktrees, name, "config.worktree"));
    const hash = createHash("sha256");
    for (const file of files)
      if (existsSync(file)) hash.update(`${file}\0`).update(readFileSync(file)).update("\0");
    return hash.digest("hex");
  }
}
