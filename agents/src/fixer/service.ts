import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db/database.js";
import { instanceId } from "../db/instance.js";
import type { Logger } from "../loop.js";
import { resolveToolchain, type Toolchain } from "./binaries.js";
import { branchFor, githubRepoFromUrl, worktreeFor, type FixerConfig } from "./config.js";
import { nodeExec, type Exec } from "./exec.js";
import type { FixerDeps } from "./fixer.js";
import { Git, gitEnv, SAFE_GIT_ARGS } from "./git.js";
import { GitHub } from "./github.js";
import { checkEnv, judgeChecks } from "./judge.js";
import { readRecording } from "./replay.js";
import { builtShopLauncher } from "./shop-launcher.js";
import {
  ensureFix,
  isFinal,
  listFixes,
  pendingFixRequests,
  unfinishedFixes,
  type Fix,
} from "./store.js";
import { createFixRunner, type FixRunResult, type FixWorkflowRunner } from "./workflow.js";

/** The recorded student rush the Judge replays, inside the repository. */
export const RUSH_RECORDING = join("agents", "src", "sentinel", "fixtures", "student-rush.jsonl");

/**
 * Removes the worktrees of finished fixes (their branches stay, for the pull request or a look in
 * the morning). A fix with an open pull request keeps its worktree until its quality gate is
 * recorded. Safe to run twice. Returns how many it removed.
 */
export async function pruneFinishedWorktrees(
  deps: Pick<FixerDeps, "db" | "git" | "config" | "log">,
): Promise<number> {
  let removed = 0;
  for (const fix of listFixes(deps.db)) {
    const waiting = fix.status === "pr_open" && fix.qualityGate === null;
    if (!isFinal(fix.status) || waiting || !existsSync(fix.worktree)) continue;
    await deps.git.removeWorktree(deps.config.repoDir, fix.worktree);
    deps.log("fix worktree removed", { fix: fix.id, status: fix.status });
    removed += 1;
  }
  return removed;
}

/** Turns `fix_requested` decisions into fixes and runs each fix's workflow, one at a time. */
export class FixerService {
  private readonly runner: FixWorkflowRunner;
  private running: Promise<FixRunResult | undefined> | undefined;

  constructor(private readonly deps: FixerDeps) {
    this.runner = createFixRunner(deps);
  }

  /** Fixes to run, a crash's or drain's unfinished workflows first, then unfinished fixes. */
  private candidates(): Fix[] {
    const resumable = new Set(this.runner.unfinished());
    const leftovers = listFixes(this.deps.db).filter((fix) => resumable.has(fix.id));
    const rest = unfinishedFixes(this.deps.db).filter((fix) => !resumable.has(fix.id));
    return [...leftovers, ...rest];
  }

  /** Queues a fix for every new fix request (one per incident, never twice). */
  queueNew(): number[] {
    const ids: number[] = [];
    const requests = pendingFixRequests(this.deps.db);
    if (requests.length === 0) return ids;
    const instance = instanceId(this.deps.db, this.deps.now());
    for (const request of requests) {
      const fix = ensureFix(
        this.deps.db,
        {
          ...request,
          branch: branchFor(instance, request.incidentId),
          worktree: worktreeFor(this.deps.config, instance, request.incidentId),
        },
        this.deps.now(),
      );
      ids.push(fix.id);
    }
    return ids;
  }

  /** Starts the next unfinished fix (a crash's leftovers first) unless one is running. */
  tick(skip: ReadonlySet<number> = new Set()): Promise<FixRunResult | undefined> | undefined {
    if (this.running !== undefined) return undefined;
    this.queueNew();
    const next = this.candidates().find((fix) => !skip.has(fix.id));
    if (next === undefined) return undefined;
    const job = this.runner
      .run(next.id)
      .then(async (result) => {
        this.deps.log("fix workflow finished", { fix: result.fixId, status: result.status });
        await pruneFinishedWorktrees(this.deps);
        return result;
      })
      .catch((error: unknown) => {
        this.deps.log("fix workflow failed", {
          fix: next.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      })
      .finally(() => {
        this.running = undefined;
      });
    this.running = job;
    return job;
  }

  /** Runs every unfinished fix once (for tests and one-off runs). */
  async drain(): Promise<void> {
    const tried = new Set<number>();
    this.queueNew();
    for (;;) {
      const next = this.candidates().find((fix) => !tried.has(fix.id));
      const job = this.tick(tried);
      if (job === undefined) return;
      if (next !== undefined) tried.add(next.id);
      await job;
    }
  }

  /** Ticks every `pollMs` until `signal` aborts, then waits for the running fix. */
  async run(pollMs: number, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      // The job logs its own outcome and never rejects.
      void this.tick();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
    await this.running;
  }
}

export interface FixerWiring {
  readonly config: FixerConfig;
  readonly db: Db;
  readonly logger: Logger;
  readonly env: NodeJS.ProcessEnv;
  readonly exec?: Exec;
  readonly now?: () => number;
  /** Shared with the incident workflows (main.ts passes the app's). */
  readonly lease?: FixerDeps["lease"];
  readonly journal?: FixerDeps["journal"];
  readonly drain?: AbortSignal;
}

/** The production Fixer, or undefined (with the reason) when it is off or cannot work here. */
export function createFixerService(wiring: FixerWiring): {
  service?: FixerService;
  reason?: string;
} {
  const { config } = wiring;
  if (!config.enabled)
    return {
      reason:
        "NW_FIXER_ENABLED is not true: incidents are detected and handled, but no fixes are written",
    };
  const rushFile = join(config.repoDir, RUSH_RECORDING);
  if (!existsSync(join(config.repoDir, ".git")))
    return { reason: `${config.repoDir} is not a git checkout` };
  if (!existsSync(rushFile)) return { reason: `the student rush recording ${rushFile} is missing` };
  const tools = resolveToolchain(wiring.env);
  if ("missing" in tools)
    return { reason: `the ${tools.missing} program was not found in a trusted directory` };
  // Every child gets the fixed PATH, never the inherited one.
  const env: NodeJS.ProcessEnv = { ...wiring.env, PATH: tools.path };
  const remoteUrl = readRemoteUrl(config, env, tools);
  if (remoteUrl === undefined)
    return { reason: `git remote ${config.gitRemote} is not set up in ${config.repoDir}` };
  const githubRepo = config.githubRepo ?? githubRepoFromUrl(remoteUrl);
  if (githubRepo === undefined)
    return {
      reason: `cannot tell the GitHub repository from ${config.gitRemote}'s URL; set NW_GITHUB_REPO`,
    };
  const exec = wiring.exec ?? nodeExec;
  const now = wiring.now ?? Date.now;
  const service = new FixerService({
    db: wiring.db,
    config,
    exec,
    git: new Git(exec, env, tools.git),
    github: new GitHub(exec, githubRepo, env, tools.gh),
    remoteUrl,
    tirion: { command: tools.tirion, env },
    judge: {
      exec,
      checks: judgeChecks(config.testTimeoutMs),
      launchShop: builtShopLauncher(),
      checkTimeoutMs: config.checkTimeoutSeconds * 1000,
      env: checkEnv(env),
    },
    rush: readRecording(rushFile),
    now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (message, fields) => {
      wiring.logger.info(message, fields);
    },
    ...(wiring.lease === undefined ? {} : { lease: wiring.lease }),
    ...(wiring.journal === undefined ? {} : { journal: wiring.journal }),
    ...(wiring.drain === undefined ? {} : { drain: wiring.drain }),
  });
  return { service };
}

/**
 * The remote's URL, read once at start-up (with hooks off and a scrubbed environment): every push
 * goes to exactly this URL, whatever a later change to git's settings says.
 */
function readRemoteUrl(
  config: FixerConfig,
  env: NodeJS.ProcessEnv,
  tools: Pick<Toolchain, "git">,
): string | undefined {
  try {
    const url = execFileSync(tools.git, [...SAFE_GIT_ARGS, "remote", "get-url", config.gitRemote], {
      cwd: config.repoDir,
      env: gitEnv(env),
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return url === "" ? undefined : url;
  } catch {
    return undefined;
  }
}
