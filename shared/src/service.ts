import { realpathSync } from "node:fs";
import type { Server } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readPort } from "./env.js";
import { closeOnSignals, startHealthServer } from "./health.js";

/** The path with every symlink resolved, or just made absolute when it does not exist. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * True when the module at `moduleUrl` is the script Node was started with. Node gives the entry
 * module its real path while `process.argv[1]` keeps the path as typed, so both are compared with
 * symlinks resolved (on macOS the temp folder itself sits behind one: /var -> /private/var).
 */
export function isMainModule(
  moduleUrl: string,
  entry: string | undefined = process.argv[1],
): boolean {
  if (entry === undefined) return false;
  if (pathToFileURL(entry).href === moduleUrl) return true;
  if (!moduleUrl.startsWith("file:")) return false;
  return realPath(fileURLToPath(moduleUrl)) === realPath(entry);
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
