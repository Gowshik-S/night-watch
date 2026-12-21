import type { Server } from "node:http";
import { readPort, runIfMain, startHealthServer } from "@night-watch/shared";
import { createNightWatchApp, modelFromConfig, type NightWatchApp } from "./app.js";
import { demoSettingsOn, modelBackendNote, readAgentsConfig } from "./config/env.js";
import { DEFAULT_PORT, SERVICE_NAME } from "./index.js";
import { startFixer } from "./fixer/start.js";
import { nightId, nightLogger, nightLogPath, recordStartup, recordStop } from "./lifecycle.js";
import { jsonLogger, type Logger } from "./loop.js";
import { startNightShiftLog } from "./night-shift/service.js";
import { readReportConfig } from "./report/config.js";
import { isNightId, reportNightId } from "./report/night.js";
import { NightEndWatcher, triggerWarning } from "./report/trigger.js";

export interface RunningAgents {
  readonly server: Server;
  readonly app: NightWatchApp;
  /** Stops the loop, waits for running workflows, closes the database and the health server. */
  stop(): Promise<void>;
  /** Why the service is unhealthy (what /health reports), or undefined while it is healthy. */
  problem(): string | undefined;
}

const SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

/** Test hooks for `start`. */
export interface StartHooks {
  /** Ends the process when the main loop dies (default `process.exit`). */
  readonly exit?: (code: number) => void;
  readonly createApp?: typeof createNightWatchApp;
}

/**
 * Starts the health endpoint and the Night Watch main loop from environment variables. If the main
 * loop ever stops on its own, /health turns red (503) and the process exits non-zero, so Docker
 * restarts it instead of keeping a healthy-looking container that does nothing.
 *
 * Every line is also written to `runs/<night-id>/night-watch.log`. Before the loop starts, the
 * start is recorded and a previous process that never stopped cleanly is reported, with the step
 * each unfinished incident had reached; the loop then resumes those incidents first. SIGTERM and
 * SIGINT drain: running workflows stop at the next step and resume after the restart.
 */
export async function start(
  env: NodeJS.ProcessEnv = process.env,
  baseLogger: Logger = jsonLogger,
  hooks: StartHooks = {},
): Promise<RunningAgents> {
  const config = readAgentsConfig(env);
  const reportConfig = readReportConfig(env);
  const logNight = config.nightId ?? nightId(Date.now(), reportConfig.night);
  const logger = nightLogger(baseLogger, nightLogPath(config.runsDir, logNight));
  const controller = new AbortController();
  const app = (hooks.createApp ?? createNightWatchApp)({
    config,
    logger,
    shutdownSignal: controller.signal,
  });
  let loopProblem: string | undefined;
  let server: Server;
  try {
    server = await startHealthServer(
      SERVICE_NAME,
      readPort(env, DEFAULT_PORT),
      undefined,
      () => loopProblem,
    );
  } catch (error) {
    app.close();
    throw error;
  }
  if (config.modelDisabledReason !== undefined)
    logger.info("model disabled", { reason: config.modelDisabledReason });
  const backend = modelBackendNote(config);
  if (backend !== undefined)
    logger.info(backend, {
      model: config.model,
      ...(config.claudeBin === undefined ? {} : { claude: config.claudeBin }),
    });
  if (config.internalTokenProblem !== undefined)
    logger.info("limits disabled: the Responder records actions but can't apply them", {
      reason: config.internalTokenProblem,
    });
  recordStartup(app.db, app.lease.owner, logger, Date.now());
  logger.info("settings", {
    model: config.model,
    poll_ms: config.pollMs,
    concurrency: config.concurrency,
    drain_grace_ms: config.drainGraceMs,
  });
  const demo = demoSettingsOn(config);
  if (demo.length > 0)
    logger.error(
      `warning: demo/test settings are on (${demo.join(", ")}); never use them for a real night`,
    );

  // Phase 7: write the morning report once the night ends (restarts are in process_started).
  // NW_NIGHT_ID set to a date fixes the report's night too; any other value only names the log.
  const fixedNight =
    config.nightId !== undefined && isNightId(config.nightId) ? config.nightId : undefined;
  const reportNight = reportNightId(config.nightId, Date.now(), reportConfig.night);
  const reportModel = modelFromConfig(config);
  const watcher = new NightEndWatcher({
    db: app.db,
    config: reportConfig,
    provider: reportModel.provider,
    disabledReason: reportModel.reason,
    logger,
    fixedNight,
  });
  watcher.start();
  logger.info("night", {
    night: reportNight,
    log_folder: logNight,
    time_zone: reportConfig.night.timeZone,
    cutoff: reportConfig.night.cutoff,
    night_end: reportConfig.nightEnd ?? null,
  });
  const warning = triggerWarning(reportConfig);
  if (warning !== undefined) logger.error(`warning: ${warning}`);
  // The short night-shift log beside the run log; without NW_NIGHT_ID also the current night's.
  const nightShift = startNightShiftLog({
    db: app.db,
    runsDir: config.runsDir,
    folders: () =>
      config.nightId === undefined
        ? [logNight, nightId(Date.now(), reportConfig.night)]
        : [logNight],
    rules: reportConfig.night,
    logger,
  });
  nightShift.sync();

  const exit = hooks.exit ?? ((code: number) => process.exit(code));
  const done = app.nightWatch.run(config.pollMs, controller.signal).then(
    () => {
      if (!controller.signal.aborted) loopProblem = "the main loop stopped";
    },
    (error: unknown) => {
      loopProblem = `the main loop stopped: ${error instanceof Error ? error.message : String(error)}`;
    },
  );
  // Phase 6: the Fixer and Judge (off unless NW_FIXER_ENABLED=true; `npm run night` turns it on).
  const fixer = startFixer({
    env,
    db: app.db,
    logger,
    pollMs: config.pollMs,
    signal: controller.signal,
    lease: app.lease,
    journal: app.journal,
  });
  let stopping: Promise<void> | undefined;
  const onSignal = (): void => void stop();
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      for (const signal of SIGNALS) process.off(signal, onSignal);
      logger.info("stopping: running workflows finish their current step, then pause");
      controller.abort();
      // Stopped first, in parallel: a report send in progress aborts cleanly at once.
      const watcherStopped = watcher.stop();
      await done;
      await fixer.done;
      await watcherStopped;
      recordStop(app.db, app.lease.owner, logger, Date.now());
      nightShift.stop();
      nightShift.sync();
      app.close();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    })();
    return stopping;
  };
  for (const signal of SIGNALS) process.once(signal, onSignal);
  void done.then(async () => {
    if (loopProblem === undefined) return;
    logger.error("main loop stopped", { error: loopProblem });
    await stop();
    exit(1);
  });
  return { server, app, stop, problem: () => loopProblem };
}

await runIfMain(import.meta.url, start);
