import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { runIfMain } from "@night-watch/shared";
import { AddressWatch, readDefaultGateway, startupNotice } from "./address-watch.js";
import { readSshTrapConfig, type SshTrapConfig } from "./config.js";
import { buildControlApp } from "./control.js";
import { loadHostKeys } from "./host-keys.js";
import { RestrictionStore } from "./restrictions.js";
import { DecoyServer } from "./server.js";
import { SshLog } from "./ssh-log.js";

export interface RunningSshTrap {
  readonly config: SshTrapConfig;
  readonly bootId: string;
  /** The port the decoy SSH server listens on (useful with port 0 in tests). */
  readonly sshPort: number;
  readonly controlUrl: string;
  readonly decoy: DecoyServer;
  readonly restrictions: RestrictionStore;
  readonly log: SshLog;
  readonly control: FastifyInstance;
  /** Stops accepting, ends open sessions, then closes the control API and the log. Safe twice. */
  close(): Promise<void>;
}

export interface StartOptions {
  readonly onSignals?: boolean;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly bootId?: string;
  /** The container's Docker gateway (default: read from /proc/net/route). */
  readonly gateway?: string;
  /** Where start-up notes and warnings go (default: stderr). */
  readonly warn?: (line: string) => void;
}

const SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

/** Starts the decoy SSH server and its control API from environment variables. */
export async function start(
  env: NodeJS.ProcessEnv = process.env,
  options: StartOptions = {},
): Promise<RunningSshTrap> {
  const config = readSshTrapConfig(env);
  const bootId = options.bootId ?? randomBytes(8).toString("hex");
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const keys = loadHostKeys(config.keyDir);
  for (const file of keys.replaced)
    warn(
      `ssh-trap: host key ${file} in ${config.keyDir} couldn't be read; replaced it with a new key`,
    );
  const log = new SshLog(config.logDir, bootId, config.logMaxBytes, config.logMaxFiles);
  const restrictions = new RestrictionStore(config.stateDir, now);
  const gateway = options.gateway ?? readDefaultGateway();
  const decoy = new DecoyServer({
    ...config,
    hostKeys: keys.keys,
    salt: keys.salt,
    log,
    restrictions,
    now,
    addressWatch: new AddressWatch({ publicMode: config.publicMode, gateway, now }),
    warn,
    ...(options.random === undefined ? {} : { random: options.random }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  });
  const control = buildControlApp({
    restrictions,
    kick: (address) => decoy.kick(address),
    allowlist: config.allowlist,
    token: config.token,
    bootId,
    health: () => ({
      connections: decoy.connections(),
      blocks: restrictions.blocks().length,
      lockdown: restrictions.lockdown() !== undefined,
      log: log.health(),
    }),
  });
  const stopSweeper = restrictions.startSweeper();
  let closing: Promise<void> | undefined;
  const onSignal = (): void => void close();
  const close = (): Promise<void> => {
    closing ??= (async () => {
      for (const signal of SIGNALS) process.off(signal, onSignal);
      stopSweeper();
      await decoy.close();
      await control.close();
      log.close();
    })();
    return closing;
  };
  try {
    const sshPort = await decoy.listen(config.sshPort, config.sshHost);
    const controlUrl = await control.listen({ port: config.controlPort, host: config.controlHost });
    if (config.tokenProblem !== undefined)
      warn(`ssh-trap: the control API only answers /health: ${config.tokenProblem}`);
    const notice = startupNotice(config.publicMode, gateway);
    if (notice !== undefined) warn(notice);
    if (options.onSignals ?? true) for (const signal of SIGNALS) process.once(signal, onSignal);
    return { config, bootId, sshPort, controlUrl, decoy, restrictions, log, control, close };
  } catch (error) {
    await close();
    throw error;
  }
}

await runIfMain(import.meta.url, () => start());
