import type { FastifyInstance, FastifyServerOptions } from "fastify";
import { buildShopApp } from "./app.js";
import type { ShopConfig } from "./config.js";
import { buildInternalApp } from "./internal.js";
import { LimitStore } from "./limits.js";
import { RequestLogWriter } from "./request-log.js";
import type { RouteDeps } from "./routes.js";
import { UserStore } from "./users.js";

export interface RunningShop {
  readonly publicUrl: string;
  /** Undefined when no internal token is configured. */
  readonly internalUrl: string | undefined;
  readonly limits: LimitStore;
  /** Stops accepting requests, waits for those in flight, then flushes the request log. Safe to call twice. */
  close(): Promise<void>;
}

export interface StartOptions {
  readonly logger?: FastifyServerOptions["logger"];
  readonly workCost?: RouteDeps["workCost"];
}

async function listen(app: FastifyInstance, port: number, host: string): Promise<string> {
  return app.listen({ port, host });
}

/** Starts the public shop and, when a token is set, the internal limits API on its own port. */
export async function startShop(
  config: ShopConfig,
  options: StartOptions = {},
): Promise<RunningShop> {
  const limits = new LimitStore({
    slowDownMax: config.slowDownMax,
    slowDownWindowMs: config.slowDownWindowMs,
  });
  const requestLog = new RequestLogWriter({
    dir: config.logDir,
    maxBytes: config.logMaxBytes,
    maxFiles: config.logMaxFiles,
  });
  const logger = options.logger ?? false;
  const shop = buildShopApp({
    limits,
    requestLog,
    users: new UserStore(),
    uploadMaxBytes: config.uploadMaxBytes,
    logger,
    ...(options.workCost === undefined ? {} : { workCost: options.workCost }),
  });
  const internal =
    config.internalToken === undefined
      ? undefined
      : buildInternalApp({ limits, token: config.internalToken, logger });
  if (internal === undefined)
    shop.log.warn("NW_INTERNAL_TOKEN is not set (or too short): internal limits API is off");

  const stopSweeper = limits.startSweeper();
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      stopSweeper();
      await Promise.all([shop.close(), internal?.close()]);
      requestLog.close();
    })();
    return closing;
  };

  try {
    const publicUrl = await listen(shop, config.port, config.host);
    const internalUrl =
      internal === undefined
        ? undefined
        : await listen(internal, config.internalPort, config.internalHost);
    return { publicUrl, internalUrl, limits, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Calls `stop` once on the first of the signals, then removes the listeners. */
export function closeOnSignals(
  stop: () => Promise<void>,
  signals: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"],
): () => void {
  const handler = (): void => {
    remove();
    void stop();
  };
  const remove = (): void => {
    for (const signal of signals) process.off(signal, handler);
  };
  for (const signal of signals) process.once(signal, handler);
  return remove;
}
