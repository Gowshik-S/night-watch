import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import { buildShopApp } from "./app.js";
import type { ShopConfig } from "./config.js";
import { DecoyKeyStore } from "./decoy-keys.js";
import { buildInternalApp } from "./internal.js";
import { LimitStore } from "./limits.js";
import { PublicMode } from "./public-mode.js";
import { RequestLogWriter, type LogFs } from "./request-log.js";
import type { RouteDeps, ShopHealth } from "./routes.js";
import { TrapProxy } from "./trap-proxy.js";
import { UserStore } from "./users.js";

export interface RunningShop {
  readonly publicUrl: string;
  /** Undefined when no usable internal token is configured. */
  readonly internalUrl: string | undefined;
  /** Random per start; in every log line, `/health` and every internal API answer. */
  readonly bootId: string;
  readonly limits: LimitStore;
  readonly requestLog: RequestLogWriter;
  readonly decoyKeys: DecoyKeyStore;
  /**
   * Stops accepting requests, waits up to the configured grace for those in flight (then closes
   * every connection still open), then flushes the request log. Safe to call twice.
   */
  close(): Promise<void>;
}

export interface StartOptions {
  readonly logger?: FastifyServerOptions["logger"];
  readonly workCost?: RouteDeps["workCost"];
  /** Test hooks: a fixed boot ID, and file-system calls for the request log. */
  readonly bootId?: string;
  readonly logFs?: LogFs;
  /** Test hook: the clock limits expire by. */
  readonly now?: () => number;
}

/** A new random boot ID: 16 lowercase hex digits. */
export function newBootId(): string {
  return randomBytes(8).toString("hex");
}

async function listen(app: FastifyInstance, port: number, host: string): Promise<string> {
  return app.listen({ port, host });
}

/**
 * Closes the app: it stops accepting connections and closes idle ones at once, lets requests in
 * flight finish for `graceMs`, then closes every connection still open (a kept-alive client or a
 * slow request can't hold shutdown up).
 */
export async function closeWithGrace(app: FastifyInstance, graceMs: number): Promise<void> {
  const timer = setTimeout(() => {
    app.server.closeAllConnections();
  }, graceMs);
  timer.unref();
  try {
    await app.close();
  } finally {
    clearTimeout(timer);
  }
}

/** Starts the public shop and, when a token is set, the internal limits API on its own port. */
export async function startShop(
  config: ShopConfig,
  options: StartOptions = {},
): Promise<RunningShop> {
  const bootId = options.bootId ?? newBootId();
  const limits = new LimitStore({
    slowDownMax: config.slowDownMax,
    slowDownWindowMs: config.slowDownWindowMs,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const requestLog = new RequestLogWriter(
    { dir: config.logDir, bootId, maxBytes: config.logMaxBytes, maxFiles: config.logMaxFiles },
    options.logFs,
  );
  const health = (): ShopHealth => {
    const log = requestLog.health();
    return { status: log.ok ? "ok" : "degraded", boot_id: bootId, log };
  };
  const logger = options.logger ?? false;
  const decoyKeys = new DecoyKeyStore();
  const trap =
    config.trapUrl === undefined
      ? undefined
      : new TrapProxy({
          url: config.trapUrl,
          timeoutMs: config.trapTimeoutMs,
          maxBodyBytes: config.trapMaxBodyBytes,
          maxResponseBytes: config.trapMaxResponseBytes,
          internalToken: config.internalToken,
          maxInFlight: config.trapMaxInFlight,
          maxInFlightPerVisitor: config.trapMaxInFlightPerVisitor,
        });
  const publicMode = config.publicMode
    ? PublicMode.from(config.trustedProxies, config.publicIdSalt ?? randomBytes(32).toString("hex"))
    : undefined;
  const shop = buildShopApp({
    decoyKeys,
    trap,
    publicMode,
    limits,
    requestLog,
    bootId,
    health,
    users: await UserStore.create(10_000, config.maxConcurrentHashes),
    uploadMaxBytes: config.uploadMaxBytes,
    maxConcurrentUploads: config.maxConcurrentUploads,
    requestTimeoutMs: config.requestTimeoutMs,
    connectionTimeoutMs: config.connectionTimeoutMs,
    logger,
    ...(options.workCost === undefined ? {} : { workCost: options.workCost }),
  });
  const internal =
    config.internalToken === undefined
      ? undefined
      : buildInternalApp({ limits, token: config.internalToken, bootId, logger, decoyKeys });
  if (internal === undefined)
    shop.log.warn(
      { reason: config.internalTokenProblem },
      "internal limits API is off: NW_INTERNAL_TOKEN is missing or unsafe",
    );

  const stopSweeper = limits.startSweeper();
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      stopSweeper();
      await Promise.all([
        closeWithGrace(shop, config.closeGraceMs),
        internal === undefined ? undefined : closeWithGrace(internal, config.closeGraceMs),
      ]);
      trap?.close();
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
    return { publicUrl, internalUrl, bootId, limits, requestLog, decoyKeys, close };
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
