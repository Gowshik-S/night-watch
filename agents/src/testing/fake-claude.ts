/** A fake `claude` CLI for the Claude Code backend's tests (like the fake Tirion in fixer-support). */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./support.js";

/**
 * How the fake answers: `ok` prints a result with `answer` as the structured output (or as text
 * without `--json-schema`); `text` answers `not json` as plain text; `garbage` prints text that is
 * not the CLI's JSON; `exit` prints a secret on stderr and exits 2; `signed-out` and `limit` print
 * the CLI's error results; `hang` starts a grandchild, writes both pids and waits a minute.
 */
export type FakeClaudeMode = "ok" | "text" | "garbage" | "exit" | "signed-out" | "limit" | "hang";

/** One call, as the fake recorded it. */
export interface FakeClaudeCall {
  readonly args: string[];
  readonly cwd: string;
  readonly cwdEntries: string[];
  readonly env: Record<string, string>;
  readonly stdin: string;
  readonly system: string | null;
}

export interface FakeClaude {
  /** The executable script (named `claude`, in its own folder). */
  readonly bin: string;
  readonly dir: string;
  calls(): FakeClaudeCall[];
  /** The fake's and its grandchild's pids (`hang` mode only, once it started). */
  pids(): number[];
}

/** A made-up value the fake prints on stderr; it must never reach a note or a report. */
export const FAKE_CLAUDE_SECRET = "fake-session-value-0123456789";

const SCRIPT = String.raw`
const { appendFileSync, readdirSync, readFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
  const systemFile = flag("--system-prompt-file");
  appendFileSync(CONFIG.log, JSON.stringify({
    args, cwd: process.cwd(), cwdEntries: readdirSync(process.cwd()), env: process.env, stdin,
    system: systemFile === undefined ? null : readFileSync(systemFile, "utf8"),
  }) + "\n");
  const print = (o) => process.stdout.write(JSON.stringify({ type: "result", ...o }) + "\n");
  const mode = CONFIG.mode;
  if (mode === "ok") {
    const structured = args.includes("--json-schema");
    print({ subtype: "success", is_error: false,
      result: structured ? "" : JSON.stringify(CONFIG.answer),
      ...(structured ? { structured_output: CONFIG.answer } : {}),
      usage: { input_tokens: 12, output_tokens: 5 } });
  } else if (mode === "text") {
    print({ subtype: "success", is_error: false, result: "not json" });
  } else if (mode === "garbage") {
    process.stdout.write("Here is your answer: maybe\n");
  } else if (mode === "exit") {
    process.stderr.write("fatal: token " + CONFIG.secret + " rejected\n");
    process.exitCode = 2;
  } else if (mode === "signed-out") {
    print({ subtype: "success", is_error: true, result: "Not logged in · Please run /login" });
    process.exitCode = 1;
  } else if (mode === "limit") {
    print({ subtype: "success", is_error: true, result: "Claude AI usage limit reached|1766000000" });
    process.exitCode = 1;
  } else if (mode === "hang") {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    writeFileSync(CONFIG.pids, JSON.stringify([process.pid, child.pid]));
    setTimeout(() => {}, 60000);
  }
});
`;

/** Writes an executable fake `claude` that answers as `mode` and records every call. */
export function fakeClaude(mode: FakeClaudeMode, answer: unknown = {}): FakeClaude {
  const root = tempDir("nw-fake-claude-");
  const dir = join(root, "bin");
  mkdirSync(dir);
  const log = join(root, "calls.jsonl");
  const pidsFile = join(root, "pids.json");
  const config = { mode, answer, log, pids: pidsFile, secret: FAKE_CLAUDE_SECRET };
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!${process.execPath}\nconst CONFIG = ${JSON.stringify(config)};\n${SCRIPT}`);
  chmodSync(bin, 0o755);
  return {
    bin,
    dir,
    calls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as FakeClaudeCall)
        : [],
    pids: () =>
      existsSync(pidsFile) ? (JSON.parse(readFileSync(pidsFile, "utf8")) as number[]) : [],
  };
}

/** True while `pid` is alive. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Waits until `check` holds, or `ms` passed. */
export async function eventually(check: () => boolean, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}
