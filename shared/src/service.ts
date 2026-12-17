import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { readPort } from "./env.js";
import { closeOnSignals, startHealthServer } from "./health.js";

/** True when the module at `moduleUrl` is the script Node was started with. */
export function isMainModule(
  moduleUrl: string,
  entry: string | undefined = process.argv[1],
): boolean {
  return entry !== undefined && pathToFileURL(entry).href === moduleUrl;
}

export async function runIfMain(
  moduleUrl: string,
  run: () => Promise<unknown>,
  entry: string | undefined = process.argv[1],
): Promise<void> {
  if (isMainModule(moduleUrl, entry)) await run();
}

/** Starts a placeholder service: a health endpoint on `PORT` that shuts down on SIGTERM or SIGINT. */
export async function runService(
  service: string,
  defaultPort: number,
  env: NodeJS.ProcessEnv,
): Promise<Server> {
  const server = await startHealthServer(service, readPort(env, defaultPort));
  closeOnSignals(server);
  return server;
}
