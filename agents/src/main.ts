import type { Server } from "node:http";
import { readPort, runIfMain, startHealthServer } from "@night-watch/shared";
import { createNightWatchApp, modelFromConfig, type NightWatchApp } from "./app.js";
import { readAgentsConfig } from "./config/env.js";
import { DEFAULT_PORT, SERVICE_NAME } from "./index.js";
import { jsonLogger, type Logger } from "./loop.js";
import { readReportConfig } from "./report/config.js";
import { markNightStarted, NightEndWatcher } from "./report/trigger.js";

export interface RunningAgents {
  readonly server: Server;
  readonly app: NightWatchApp;
  /** Stops the loop, waits for running workflows, closes the database and the health server. */
  stop(): Promise<void>;
}

const SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

/** Starts the health endpoint and the Night Watch main loop from environment variables. */
export async function start(
  env: NodeJS.ProcessEnv = process.env,
  logger: Logger = jsonLogger,
): Promise<RunningAgents> {
  const config = readAgentsConfig(env);
  const reportConfig = readReportConfig(env);
  const app = createNightWatchApp({ config, logger });
  let server: Server;
  try {
    server = await startHealthServer(SERVICE_NAME, readPort(env, DEFAULT_PORT));
  } catch (error) {
    app.close();
    throw error;
  }
  if (config.modelDisabledReason !== undefined)
    logger.info("model disabled", { reason: config.modelDisabledReason });
  if (config.internalTokenProblem !== undefined)
    logger.info("limits disabled: the Responder records actions but can't apply them", {
      reason: config.internalTokenProblem,
    });
  logger.info("night watch started", {
    model: config.model,
    poll_ms: config.pollMs,
    concurrency: config.concurrency,
  });

  // Phase 7: mark the night (a second mark means a restart) and write the report when it ends.
  const nightId = markNightStarted(app.db, Date.now());
  const reportModel = modelFromConfig(config);
  const watcher = new NightEndWatcher({
    db: app.db,
    config: reportConfig,
    provider: reportModel.provider,
    disabledReason: reportModel.reason,
    logger,
  });
  watcher.start();
  logger.info("night", { night: nightId, night_end: reportConfig.nightEnd ?? null });

  const controller = new AbortController();
  const done = app.nightWatch.run(config.pollMs, controller.signal).catch((error: unknown) => {
    logger.error("main loop stopped", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  let stopping: Promise<void> | undefined;
  const onSignal = (): void => void stop();
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      for (const signal of SIGNALS) process.off(signal, onSignal);
      controller.abort();
      await done;
      await watcher.stop();
      app.close();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
      logger.info("night watch stopped");
    })();
    return stopping;
  };
  for (const signal of SIGNALS) process.once(signal, onSignal);
  return { server, app, stop };
}

await runIfMain(import.meta.url, start);
