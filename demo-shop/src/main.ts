import { runIfMain } from "@night-watch/shared";
import { readConfig } from "./config.js";
import { closeOnSignals, startShop, type RunningShop } from "./server.js";

/** Starts the demo shop from environment variables, with structured app logs on stdout. */
export async function start(
  env: NodeJS.ProcessEnv = process.env,
  appLogs = true,
  signals: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"],
): Promise<RunningShop> {
  const shop = await startShop(readConfig(env), {
    logger: appLogs ? { level: env.LOG_LEVEL ?? "info" } : false,
  });
  closeOnSignals(() => shop.close(), signals);
  return shop;
}

await runIfMain(import.meta.url, () => start());
