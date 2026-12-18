import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db/database.js";
import type { Logger } from "../loop.js";
import { branchFor, worktreeFor, type FixerConfig } from "./config.js";
import { nodeExec, type Exec } from "./exec.js";
import type { FixerDeps } from "./fixer.js";
import { Git } from "./git.js";
import { GitHub } from "./github.js";
import { checkEnv, DEFAULT_CHECKS } from "./judge.js";
import { readRecording } from "./replay.js";
import { builtShopLauncher } from "./shop-launcher.js";
import { ensureFix, listFixes, pendingFixRequests, unfinishedFixes, type Fix } from "./store.js";
import { createFixRunner, type FixRunResult, type FixWorkflowRunner } from "./workflow.js";

/** The recorded student rush the Judge replays, inside the repository. */
export const RUSH_RECORDING = join("agents", "src", "sentinel", "fixtures", "student-rush.jsonl");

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
    for (const request of pendingFixRequests(this.deps.db)) {
      const fix = ensureFix(
        this.deps.db,
        {
          ...request,
          branch: branchFor(request.incidentId),
          worktree: worktreeFor(this.deps.config, request.incidentId),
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
      .then((result) => {
        this.deps.log("fix workflow finished", { fix: result.fixId, status: result.status });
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
  const { config, env } = wiring;
  if (!config.enabled)
    return {
      reason:
        "NW_FIXER_ENABLED is not true: incidents are detected and handled, but no fixes are written",
    };
  const rushFile = join(config.repoDir, RUSH_RECORDING);
  if (!existsSync(join(config.repoDir, ".git")))
    return { reason: `${config.repoDir} is not a git checkout` };
  if (!existsSync(rushFile)) return { reason: `the student rush recording ${rushFile} is missing` };
  const exec = wiring.exec ?? nodeExec;
  const now = wiring.now ?? Date.now;
  const service = new FixerService({
    db: wiring.db,
    config,
    exec,
    git: new Git(exec, env),
    github: new GitHub(exec, env),
    tirion: { command: "tirion", env },
    judge: {
      exec,
      checks: DEFAULT_CHECKS,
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
