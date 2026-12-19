import type { NightRules } from "@night-watch/shared";
import type { Db } from "../db/database.js";
import { errorMessage, type Logger } from "../log.js";
import { nightShiftTarget, syncNightShiftLog } from "./writer.js";

/** How often the agents bring the night-shift log up to date. */
export const NIGHT_SHIFT_EVERY_MS = 5_000;

export interface NightShiftOptions {
  readonly db: Db;
  readonly runsDir: string;
  /** The folders to keep up to date (the run log's folder, and the current night's). */
  readonly folders: () => readonly string[];
  readonly rules: NightRules;
  readonly logger: Logger;
  readonly everyMs?: number;
}

export interface NightShiftLog {
  /** Brings every folder's log up to date now; never throws. */
  sync(): void;
  /** Stops the timer (call `sync` once more first to write the last lines). */
  stop(): void;
}

/**
 * Keeps `runs/<night-id>/night-shift.log` up to date while the agents run. A failure is logged
 * once (until the error changes) and never stops the agents: the next sync catches up.
 */
export function startNightShiftLog(options: NightShiftOptions): NightShiftLog {
  let lastProblem: string | undefined;
  const sync = (): void => {
    for (const folder of new Set(options.folders())) {
      try {
        syncNightShiftLog(options.db, nightShiftTarget(options.runsDir, folder, options.rules));
        lastProblem = undefined;
      } catch (error) {
        const problem = errorMessage(error);
        if (problem !== lastProblem)
          options.logger.error("night-shift log not updated", { folder, error: problem });
        lastProblem = problem;
      }
    }
  };
  const timer = setInterval(sync, options.everyMs ?? NIGHT_SHIFT_EVERY_MS);
  timer.unref();
  return {
    sync,
    stop: () => {
      clearInterval(timer);
    },
  };
}
