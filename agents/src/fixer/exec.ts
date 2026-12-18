import { spawn } from "node:child_process";

export interface ExecOptions {
  readonly cwd: string;
  /** The child's whole environment; defaults to this process's. */
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly input?: string;
  /** Aborting it kills the command's whole process group, like a timeout. */
  readonly signal?: AbortSignal;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** True when `signal` stopped the command. */
  readonly cancelled?: boolean;
}

/** Runs one program with arguments, never through a shell. */
export type Exec = (
  command: string,
  args: readonly string[],
  options: ExecOptions,
) => Promise<ExecResult>;

const MAX_OUTPUT = 2 * 1024 * 1024;
/** After the program exits, how long its output pipes may stay open (a leftover child can hold them). */
const OUTPUT_GRACE_MS = 250;
/** After a kill, the longest we wait for the program to exit before giving up on it. */
const KILL_DEADLINE_MS = 1000;

function capped(chunks: Buffer[]): string {
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length > MAX_OUTPUT ? text.slice(text.length - MAX_OUTPUT) : text;
}

/**
 * Sends `signal` to the whole process group led by `pid` (children started with `detached: true`
 * lead their own group), falling back to the process alone unless `groupOnly` (after the process
 * has exited its pid may belong to someone else, so only its group is signalled). Never throws.
 */
export function killGroup(
  pid: number | undefined,
  signal: NodeJS.Signals,
  groupOnly = false,
): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    if (groupOnly) return;
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/**
 * The real `Exec`: `spawn` without a shell, in its own process group, output kept in memory. A
 * timeout or an abort kills the whole group (so `sh -c "x & y"` or `npm test` cannot leave workers
 * behind), and the result settles when the program exits plus a short grace for its output, or at
 * a hard deadline after the kill, never waiting on pipes a leftover child holds open. Whatever the
 * program left running in its group is killed once it exits.
 */
export const nodeExec: Exec = (command, args, options) =>
  new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let exitCode: number | undefined;
    const timers: NodeJS.Timeout[] = [];
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({
        exitCode: code,
        stdout: capped(out),
        stderr: capped(err),
        timedOut,
        ...(cancelled ? { cancelled: true } : {}),
      });
    };
    const stop = (): void => {
      killGroup(child.pid, "SIGKILL");
      timers.push(
        setTimeout(() => {
          finish(exitCode ?? 137);
        }, KILL_DEADLINE_MS),
      );
    };
    function onAbort(): void {
      if (settled) return;
      cancelled = true;
      stop();
    }
    if (options.timeoutMs !== undefined)
      timers.push(
        setTimeout(() => {
          timedOut = true;
          stop();
        }, options.timeoutMs),
      );
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      if (settled) return;
      err.push(Buffer.from(error.message));
      finish(child.pid === undefined ? 127 : (exitCode ?? 1));
    });
    child.on("exit", (code) => {
      exitCode = code ?? 1;
      // Anything the program left running in its group goes with it.
      killGroup(child.pid, "SIGKILL", true);
      timers.push(
        setTimeout(() => {
          finish(exitCode ?? 1);
        }, OUTPUT_GRACE_MS),
      );
    });
    child.on("close", (code) => {
      finish(exitCode ?? code ?? 1);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
    if (options.signal?.aborted === true) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
  });

export interface ExecRecord {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
}

/** Wraps an `Exec` and remembers every command, for logs and for tests. */
export function recordingExec(inner: Exec, records: ExecRecord[]): Exec {
  return (command, args, options) => {
    records.push({ command, args: [...args], cwd: options.cwd });
    return inner(command, args, options);
  };
}

/** The last `max` characters, for failure messages. */
export function tail(text: string, max = 4000): string {
  return text.length > max ? `...${text.slice(text.length - max)}` : text;
}
