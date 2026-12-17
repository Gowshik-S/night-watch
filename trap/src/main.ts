import type { FastifyInstance } from "fastify";
import { runIfMain } from "@night-watch/shared";
import { buildTrapApp } from "./app.js";
import { readTrapConfig } from "./config.js";
import { TrapLog } from "./trap-log.js";

export interface RunningTrap {
  readonly app: FastifyInstance;
  readonly url: string;
  readonly log: TrapLog;
  /** Stops accepting requests, waits for those in flight, then closes the log. Safe to call twice. */
  close(): Promise<void>;
}

const SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

/** Starts the fake admin app from environment variables. */
export async function start(
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly random?: () => number; readonly onSignals?: boolean } = {},
): Promise<RunningTrap> {
  const config = readTrapConfig(env);
  const log = new TrapLog(config.logDir, config.logMaxBytes);
  const app = buildTrapApp({
    log,
    delayMs: config.delayMs,
    jitterMs: config.jitterMs,
    maxBodyBytes: config.maxBodyBytes,
    maxConnections: config.maxConnections,
    requestTimeoutMs: config.requestTimeoutMs,
    ...(options.random === undefined ? {} : { random: options.random }),
  });
  let closing: Promise<void> | undefined;
  const onSignal = (): void => void close();
  const close = (): Promise<void> => {
    closing ??= (async () => {
      for (const signal of SIGNALS) process.off(signal, onSignal);
      await app.close();
      log.close();
    })();
    return closing;
  };
  try {
    const url = await app.listen({ port: config.port, host: config.host });
    if (options.onSignals ?? true) for (const signal of SIGNALS) process.once(signal, onSignal);
    return { app, url, log, close };
  } catch (error) {
    await close();
    throw error;
  }
}

await runIfMain(import.meta.url, () => start());
