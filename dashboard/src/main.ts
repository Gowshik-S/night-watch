import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runIfMain } from "@night-watch/shared";
import { buildDashboardApp, type DashboardApp } from "./server/app.js";
import { readDashboardConfig, type DashboardConfig } from "./server/config.js";
import { EventReader } from "./server/reader.js";

/** Vite builds the screen into dist/web, next to the compiled server. */
export function defaultWebDir(moduleUrl: string = import.meta.url): string | null {
  const dir = fileURLToPath(new URL("../dist/web/", moduleUrl));
  return existsSync(`${dir}index.html`) ? dir : null;
}

export interface RunningDashboard {
  readonly config: DashboardConfig;
  readonly server: DashboardApp;
  readonly url: string;
  stop(): Promise<void>;
}

const SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

/** Starts the read-only API (and the built screen, when present) from environment variables. */
export async function start(env: NodeJS.ProcessEnv = process.env): Promise<RunningDashboard> {
  const config = readDashboardConfig(env, defaultWebDir());
  const reader = new EventReader(config.dbPath);
  const server = buildDashboardApp(reader, config, { level: env.LOG_LEVEL ?? "info" });
  const url = await server.app.listen({ host: config.host, port: config.port });
  let stopping: Promise<void> | undefined;
  const onSignal = (): void => void stop();
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      for (const signal of SIGNALS) process.off(signal, onSignal);
      await server.app.close();
      reader.close();
    })();
    return stopping;
  };
  for (const signal of SIGNALS) process.once(signal, onSignal);
  return { config, server, url, stop };
}

await runIfMain(import.meta.url, start);
