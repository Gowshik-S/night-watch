import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanTempDirs } from "../testing/support.js";
import { gitFixture, type GitFixture } from "../testing/fixer-support.js";
import { nodeExec, recordingExec, type ExecRecord } from "./exec.js";
import { byCodeUnit, Git, gitEnv, parseStatusZ, SAFE_GIT_ARGS } from "./git.js";
import { ghEnv, GitHub, ownOpenPr } from "./github.js";
import { FIX_SCOPE, scopeCheck } from "./judge.js";

afterEach(cleanTempDirs);

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@localhost", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

async function worktree(fixture: GitFixture, git: Git, name = "wt"): Promise<string> {
  const path = join(fixture.fixesDir, name);
  await git.ensureWorktree(fixture.repo, path, `fix/${name}`, "main", false);
  return path;
}

describe("git safety", () => {
  it("puts the hook and fsmonitor switches before every git command, with a scrubbed environment", async () => {
    const fixture = await gitFixture();
    const records: ExecRecord[] = [];
    const git = new Git(recordingExec(nodeExec, records), {
      PATH: process.env.PATH ?? "",
      HOME: "/h",
      ANTHROPIC_API_KEY: "secret",
      NW_INTERNAL_TOKEN: "secret",
      GIT_AUTHOR_NAME: "A",
      SSH_AUTH_SOCK: "/s",
    });
    await git.head(fixture.repo);
    expect(records[0]?.args.slice(0, SAFE_GIT_ARGS.length)).toEqual([
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
    ]);
    expect(
      gitEnv({ PATH: "/b", HOME: "/h", GH_TOKEN: "t", GIT_COMMITTER_EMAIL: "e", X: "y" }),
    ).toEqual({ PATH: "/b", HOME: "/h", GIT_COMMITTER_EMAIL: "e" });
    expect(ghEnv({ PATH: "/b", HOME: "/h", GH_TOKEN: "t", ANTHROPIC_API_KEY: "k" })).toEqual({
      PATH: "/b",
      HOME: "/h",
      GH_TOKEN: "t",
    });
  });

  it("does not run a hook a fix wrote", async () => {
    const fixture = await gitFixture();
    const git = new Git(nodeExec);
    const path = await worktree(fixture, git);
    const hooks = join(fixture.repo, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    const marker = join(fixture.fixesDir, "hook-ran");
    writeFileSync(join(hooks, "pre-commit"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    writeFileSync(join(path, "demo-shop", "x.ts"), "x\n");
    await git.commitAll(path, "a commit");
    expect(() => execFileSync("test", ["-e", marker])).toThrow();
  });

  it("sees both sides of a rename, staged or committed, so a file cannot leave the scope", async () => {
    const fixture = await gitFixture();
    const git = new Git(nodeExec);
    const path = await worktree(fixture, git);
    mkdirSync(join(path, "agents"), { recursive: true });
    sh(path, "mv", "demo-shop/src/routes.ts", "agents/routes.ts");
    expect(await git.changedFiles(path)).toEqual(["agents/routes.ts", "demo-shop/src/routes.ts"]);
    expect(scopeCheck(await git.filesSince(path, "main")).passed).toBe(false);
    // Committed the other way round: a file outside moved into the demo shop.
    writeFileSync(join(fixture.repo, "agents.ts"), "a\n");
    sh(fixture.repo, "add", "agents.ts");
    sh(fixture.repo, "commit", "-m", "agents file on main");
    const other = await worktree(fixture, git, "wt2");
    mkdirSync(join(other, "demo-shop", "lib"), { recursive: true });
    sh(other, "mv", "agents.ts", "demo-shop/lib/agents.ts");
    sh(other, "commit", "-m", "rename into the shop");
    expect(await git.filesSince(other, "main")).toEqual(["agents.ts", "demo-shop/lib/agents.ts"]);
  });

  it("parses NUL-separated status, names with spaces and arrows included", () => {
    expect(parseStatusZ("?? demo-shop/a b.ts\0 D x -> y\0!! demo-shop/.env\0")).toEqual([
      { code: "??", path: "demo-shop/a b.ts" },
      { code: " D", path: "x -> y" },
      { code: "!!", path: "demo-shop/.env" },
    ]);
  });

  it("orders file names by code unit, whatever the locale", () => {
    const names = ["b.ts", "B.ts", "a/b", "a-b", "é.ts", "e.ts", "a", "a"];
    expect([...names].sort(byCodeUnit)).toEqual([
      "B.ts",
      "a",
      "a",
      "a-b",
      "a/b",
      "b.ts",
      "e.ts",
      "é.ts",
    ]);
  });

  it("lists ignored files a fix left in the demo shop, but not build output", async () => {
    const fixture = await gitFixture();
    writeFileSync(
      join(fixture.repo, ".gitignore"),
      "node_modules/\ndist/\n*.local\n*.tsbuildinfo\n",
    );
    sh(fixture.repo, "commit", "-am", "ignore more");
    const git = new Git(nodeExec);
    const path = await worktree(fixture, git);
    mkdirSync(join(path, "demo-shop", "dist"), { recursive: true });
    writeFileSync(join(path, "demo-shop", "dist", "main.js"), "built\n");
    writeFileSync(join(path, "demo-shop", "tsconfig.tsbuildinfo"), "{}\n");
    writeFileSync(join(path, "demo-shop", "secret.local"), "x\n");
    writeFileSync(join(path, "demo-shop", "distribution.local"), "x\n");
    writeFileSync(join(path, "elsewhere.local"), "x\n");
    expect((await git.ignoredFiles(path, FIX_SCOPE)).sort(byCodeUnit)).toEqual([
      "demo-shop/distribution.local",
      "demo-shop/secret.local",
    ]);
    expect(await git.changedFiles(path)).toEqual([]);
  });

  it("notices a change to git's settings, the shared config or a worktree's", async () => {
    const fixture = await gitFixture();
    const git = new Git(nodeExec);
    const path = await worktree(fixture, git);
    const before = await git.configHash(fixture.repo);
    expect(await git.configHash(path)).toBe(before);
    sh(path, "config", "core.sshCommand", "echo hi");
    expect(await git.configHash(fixture.repo)).not.toBe(before);
  });

  it("refuses an existing worktree or branch it has no record of, and reuses one it has", async () => {
    const fixture = await gitFixture();
    const git = new Git(nodeExec);
    sh(fixture.repo, "branch", "fix/someone-else");
    const path = join(fixture.fixesDir, "x");
    await expect(
      git.ensureWorktree(fixture.repo, path, "fix/someone-else", "main", false),
    ).rejects.toThrow(/already exists/);
    expect(await git.ensureWorktree(fixture.repo, path, "fix/someone-else", "main", true)).toEqual({
      reused: false,
      createdBranch: false,
    });
    await expect(
      git.ensureWorktree(fixture.repo, path, "fix/someone-else", "main", false),
    ).rejects.toThrow(/already exists/);
    expect(await git.worktreeOn(path, "fix/someone-else")).toBe(true);
    await git.removeWorktree(fixture.repo, path);
    expect(await git.worktreeOn(path, "fix/someone-else")).toBe(false);
  });

  it("judges a clean detached checkout of exactly the worktree's contents", async () => {
    const fixture = await gitFixture();
    const git = new Git(nodeExec);
    const path = await worktree(fixture, git);
    writeFileSync(join(path, "demo-shop", "fix.ts"), "fixed\n");
    const sha = await git.snapshot(path, "snapshot");
    expect(await git.currentBranch(path)).toBe("fix/wt");
    expect(await git.commitsAhead(path, "main")).toBe(0);
    const checkout = join(fixture.fixesDir, ".judge", "c");
    await git.addDetachedWorktree(fixture.repo, checkout, sha);
    expect(sh(checkout, "status", "--porcelain")).toBe("");
    expect(sh(checkout, "show", "HEAD:demo-shop/fix.ts")).toBe("fixed");
    expect(await git.stagedTree(path)).toBe(await git.treeOf(path, sha));
  });
});

describe("pull requests", () => {
  const sha = "a".repeat(40);
  const pr = { number: 1, url: "u", state: "OPEN", isCrossRepository: false, headRefOid: sha };
  it("reuses only an open pull request from this repository at the pushed commit", () => {
    expect(ownOpenPr([pr], sha)).toEqual({ number: 1, url: "u", state: "OPEN" });
    expect(ownOpenPr([{ ...pr, isCrossRepository: true }], sha)).toBeUndefined();
    expect(ownOpenPr([{ ...pr, state: "CLOSED" }], sha)).toBeUndefined();
    expect(ownOpenPr([{ ...pr, state: "MERGED" }], sha)).toBeUndefined();
    expect(ownOpenPr([{ ...pr, headRefOid: "b".repeat(40) }], sha)).toBeUndefined();
    expect(ownOpenPr([{ number: 2, url: "v", state: "OPEN" }], sha)).toBeUndefined();
  });

  it("names the repository in every gh call", async () => {
    const records: ExecRecord[] = [];
    const exec = recordingExec(
      () => Promise.resolve({ exitCode: 0, stdout: "[]", stderr: "", timedOut: false }),
      records,
    );
    const github = new GitHub(exec, "acme/demo", { PATH: "/b", ANTHROPIC_API_KEY: "k" });
    await github.findPr("/r", "fix/x", sha);
    await github.checks("/r", 7);
    expect(records.map((r) => r.args.slice(-2))).toEqual([
      ["--repo", "acme/demo"],
      ["--repo", "acme/demo"],
    ]);
    expect(records[1]?.args.slice(0, 3)).toEqual(["pr", "checks", "7"]);
  });
});
