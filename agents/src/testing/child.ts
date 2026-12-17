/** Runs the agents process (`main.ts`) as a real child, for the crash tests and the demo. */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");

/** Node flags that run the TypeScript sources without a build. */
export const TS_NODE_FLAGS = [
  "--experimental-transform-types",
  "--disable-warning=ExperimentalWarning",
  "--conditions=@night-watch/source",
  "--import",
  join(SRC, "testing", "ts-hooks.ts"),
] as const;

export interface AgentsChild {
  readonly process: ChildProcess;
  /** Everything the child wrote to stderr so far (for failure messages). */
  stderr(): string;
  /** Resolves with the exit code and signal. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** Starts `agents/src/main.ts` with exactly `env` (plus PATH and HOME), never the parent's keys. */
export function spawnAgents(env: Record<string, string>, inheritOutput = false): AgentsChild {
  const child = spawn(process.execPath, [...TS_NODE_FLAGS, join(SRC, "main.ts")], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PORT: "0", ...env },
    stdio: ["ignore", inheritOutput ? "inherit" : "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    if (inheritOutput) process.stderr.write(chunk);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => {
      resolve({ code, signal });
    }),
  );
  return { process: child, stderr: () => stderr, exited };
}

/** The run log's text, or "" before it exists. */
export function readLog(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/**
 * Waits until `pattern` matches a line of the run log written after byte `from`. Fails when the
 * child exits first or after `timeoutMs`.
 */
export async function waitForLog(
  path: string,
  pattern: RegExp,
  child: AgentsChild,
  { from = 0, timeoutMs = 30_000 }: { from?: number; timeoutMs?: number } = {},
): Promise<string> {
  const started = Date.now();
  for (;;) {
    const line = readLog(path)
      .slice(from)
      .split("\n")
      .find((l) => pattern.test(l));
    if (line !== undefined) return line;
    if (child.process.exitCode !== null || child.process.signalCode !== null)
      throw new Error(`the agents process exited before ${String(pattern)}:\n${child.stderr()}`);
    if (Date.now() - started > timeoutMs)
      throw new Error(`timed out waiting for ${String(pattern)}:\n${child.stderr()}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Kills the child with SIGKILL (no clean-up of any kind runs) and waits for it to be gone. */
export async function pullThePlug(child: AgentsChild): Promise<void> {
  child.process.kill("SIGKILL");
  const { signal } = await child.exited;
  if (signal !== "SIGKILL") throw new Error(`expected SIGKILL, got ${String(signal)}`);
}
