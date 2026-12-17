import { runIfMain, runService } from "@night-watch/shared";
import { DEFAULT_PORT, SERVICE_NAME } from "./index.js";

export function start(env: NodeJS.ProcessEnv = process.env) {
  return runService(SERVICE_NAME, DEFAULT_PORT, env);
}

await runIfMain(import.meta.url, start);
