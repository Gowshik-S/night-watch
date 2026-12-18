import { spawn } from "node:child_process";

export interface ExecOptions {
  readonly cwd: string;
  /** The child's whole environment; defaults to this process's. */
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly input?: string;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** Runs one program with arguments, never through a shell. */
export type Exec = (
  command: string,
  args: readonly string[],
  options: ExecOptions,
) => Promise<ExecResult>;

const MAX_OUTPUT = 2 * 1024 * 1024;

function capped(chunks: Buffer[]): string {
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length > MAX_OUTPUT ? text.slice(text.length - MAX_OUTPUT) : text;
}

/** The real `Exec`: `spawn` without a shell, a timeout that kills the child, output kept in memory. */
export const nodeExec: Exec = (command, args, options) =>
  new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout: "", stderr: error.message, timedOut: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout: capped(out), stderr: capped(err), timedOut });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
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
