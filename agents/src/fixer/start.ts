import type { Db } from "../db/database.js";
import type { LeaseOptions } from "../db/leases.js";
import type { ClosableJournalStore } from "../workflow/journal.js";
import type { Logger } from "../loop.js";
import { readFixerConfig } from "./config.js";
import { createFixerService } from "./service.js";

export interface StartedFixer {
  readonly enabled: boolean;
  /** Resolves when the Fixer loop has stopped (after `signal` aborts) and its running fix finished. */
  readonly done: Promise<void>;
}

/**
 * Phase 6 hook for main.ts: starts the Fixer loop when NW_FIXER_ENABLED is true and logs clearly
 * why it is off otherwise (the dockerised agents run without it).
 */
export function startFixer(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly db: Db;
  readonly logger: Logger;
  readonly pollMs: number;
  /** Aborted at shutdown: the loop stops and the running fix drains at its next step. */
  readonly signal: AbortSignal;
  readonly lease?: LeaseOptions;
  readonly journal?: ClosableJournalStore | false;
}): StartedFixer {
  const config = readFixerConfig(options.env);
  const { service, reason } = createFixerService({
    config,
    db: options.db,
    logger: options.logger,
    env: options.env,
    drain: options.signal,
    ...(options.lease === undefined ? {} : { lease: options.lease }),
    ...(options.journal === undefined ? {} : { journal: options.journal }),
  });
  if (service === undefined) {
    options.logger.info("fixer disabled", { reason });
    return { enabled: false, done: Promise.resolve() };
  }
  options.logger.info("fixer enabled", {
    model: config.model,
    timeout_seconds: config.timeoutSeconds,
    max_runs_per_night: config.maxRunsPerNight,
    retries: config.retries,
    repo: config.repoDir,
    fixes_dir: config.fixesDir,
    pr_base: config.prBase,
  });
  const done = service
    .run(Math.max(options.pollMs, 1000), options.signal)
    .catch((error: unknown) => {
      options.logger.error("fixer stopped", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  return { enabled: true, done };
}
