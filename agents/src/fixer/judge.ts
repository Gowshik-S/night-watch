import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestLogLine } from "@night-watch/shared";
import type { IncidentSignals } from "../sentinel/signals.js";
import { DEFAULT_TEST_TIMEOUT_MS } from "./config.js";
import { tail, type Exec } from "./exec.js";
import { attackPlan, attackStopped, Replayer, rushPassed, rushPlan } from "./replay.js";
import type { ShopLauncher } from "./shop-launcher.js";
import type { WeakSpot } from "./weak-spots.js";

export interface JudgeCheck {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
}

/** The only folder a fix may change, without and with its trailing slash. */
const FIX_SCOPE_DIR = "demo-shop";
export const FIX_SCOPE = `${FIX_SCOPE_DIR}/`;

/**
 * The project's own checks, in order. `build` also builds the demo shop the replays start. Lint,
 * typecheck and build cover the whole repository. The tests check runs only the tests of the fix
 * scope (a fix may only change `demo-shop/`), without coverage and with `testTimeoutMs` per test and
 * hook, so it passes on a small, busy server where Vitest's 5 s default does not. The full suite
 * still runs in CI on the pull request, and the Judge already waits for the "SonarQube quality
 * gate" check, whose CI job runs the full `npm test` first, so a fix that breaks anything else
 * still never passes. Pure.
 */
export function judgeChecks(testTimeoutMs = DEFAULT_TEST_TIMEOUT_MS): JudgeCheck[] {
  const limit = String(testTimeoutMs);
  return [
    { name: "lint", command: "npm", args: ["run", "lint"] },
    { name: "typecheck", command: "npm", args: ["run", "typecheck"] },
    {
      name: "tests",
      command: "npx",
      args: ["vitest", "run", FIX_SCOPE_DIR, `--testTimeout=${limit}`, `--hookTimeout=${limit}`],
    },
    { name: "build", command: "npm", args: ["run", "build"] },
  ];
}

/**
 * The format check: Prettier on the files the fix changed (the project's `.prettierignore` still
 * applies, and files Prettier has no parser for are skipped), so a fix CI's `format:check` would
 * refuse is sent back to Tirion instead. Pure.
 */
export function formatCheck(files: readonly string[]): JudgeCheck {
  return {
    name: "format",
    command: "npx",
    args: ["prettier", "--check", "--ignore-unknown", ...files],
  };
}

/** How much of a failed check's output the verdict keeps. */
const OUTPUT_MAX = 6000;
// eslint-disable-next-line no-control-regex -- terminal colour codes are what it removes
const ANSI = /\u001b\[[0-9;]*m/g;
/** Vitest's lines worth keeping: failed files and tests, error headlines and the summary. */
const KEY_LINE =
  /^\s*(?:FAIL\s|×|✗|❯.*\bfailed\b|Test Files\s|Tests\s|Errors\s|Duration\s|\w*Error:)/;
/** Node's warnings, which fill stderr and say nothing about the failure. */
const NOISE_LINE = /ExperimentalWarning|--trace-warnings/;

/**
 * A failed check's output for the verdict: the key lines of stdout (for Vitest the names of the
 * failed tests, their errors and the summary, each once) first, then the end of stdout and stderr
 * without Node's warnings, about `max` characters in all. Pure.
 */
export function checkOutput(stdout: string, stderr: string, max = OUTPUT_MAX): string {
  const lines = stdout.replaceAll(ANSI, "").split("\n");
  const key = [...new Set(lines.filter((line) => KEY_LINE.test(line)).map((l) => l.trimEnd()))];
  let head = key.join("\n");
  const half = Math.floor(max / 2);
  if (head.length > half) head = `${head.slice(0, half)}...`;
  const quiet = stderr
    .split("\n")
    .filter((line) => !NOISE_LINE.test(line))
    .join("\n");
  const rest = tail(`${stdout.replaceAll(ANSI, "")}\n${quiet}`.trim(), max - head.length);
  return head === "" ? rest : `${head}\n\n${rest}`;
}

export interface CheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly summary: string;
}

export interface JudgeVerdict {
  readonly passed: boolean;
  readonly results: readonly CheckResult[];
  /** What failed, with output, for the morning report and Tirion's retry. */
  readonly failure?: string;
}

export interface JudgeDeps {
  readonly exec: Exec;
  readonly checks: readonly JudgeCheck[];
  /** The format check for the changed files that still exist (default: `formatCheck`). */
  readonly formatCheck?: (files: readonly string[]) => JudgeCheck;
  readonly launchShop: ShopLauncher;
  readonly checkTimeoutMs: number;
  /** The environment the checks run with; scrubbed again by `checkEnv`. */
  readonly env: NodeJS.ProcessEnv;
  /** One deadline for the whole Judge (default: every check's timeout plus two). */
  readonly deadlineMs?: number;
  /** Each replay request's own limit (default 10 s). */
  readonly requestTimeoutMs?: number;
}

export interface JudgeInput {
  readonly repoDir: string;
  /** A clean detached checkout of the commit being judged (nothing ignored or uncommitted). */
  readonly checkout: string;
  readonly spot: WeakSpot;
  readonly signals: IncidentSignals;
  readonly rush: readonly RequestLogLine[];
  /** Files the branch changed since its base, renames split into both paths. */
  readonly changedFiles: readonly string[];
  /** Git-ignored files the fix left in the demo shop (never committed, so refused). */
  readonly ignoredFiles?: readonly string[];
}

/**
 * The checks' environment: PATH, temp folders and the language only, HOME pointed at `home` (a
 * throwaway folder, so no sign-in, npm token or git setting of this machine reaches a test). Pure.
 */
export function checkEnv(env: NodeJS.ProcessEnv, home?: string): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG"];
  const out: NodeJS.ProcessEnv = { CI: "1" };
  for (const key of keep) if (env[key] !== undefined) out[key] = env[key];
  if (home !== undefined) {
    out.HOME = home;
    out.npm_config_cache = join(home, ".npm");
    out.npm_config_update_notifier = "false";
  }
  return out;
}

/** Files outside the demo shop, which a fix must not touch. */
export function outOfScope(files: readonly string[]): string[] {
  return files.filter((file) => !file.startsWith(FIX_SCOPE));
}

/**
 * The scope check: the fix changed something, only inside the demo shop, and left no git-ignored
 * file there (that file would be judged nowhere and never committed). Pure.
 */
export function scopeCheck(
  changed: readonly string[],
  ignored: readonly string[] = [],
): CheckResult {
  const strays = outOfScope(changed);
  if (changed.length === 0)
    return { name: "scope", passed: false, summary: "the fix changed no files" };
  if (strays.length > 0)
    return {
      name: "scope",
      passed: false,
      summary: `changed files outside ${FIX_SCOPE}: ${strays.join(", ")}`,
    };
  if (ignored.length > 0)
    return {
      name: "scope",
      passed: false,
      summary: `files in ${FIX_SCOPE} that git ignores, so they would not be committed: ${ignored.join(", ")}`,
    };
  return {
    name: "scope",
    passed: true,
    summary: `${String(changed.length)} files in ${FIX_SCOPE}`,
  };
}

/**
 * Gives a checkout its own `node_modules`: a copy-on-write clone of the main checkout's (`cp -c` on
 * APFS, `--reflink=auto` elsewhere), else a real copy, never links, so code in the checkout cannot
 * change the real dependencies. The `@night-watch` links are relative, so in the clone they point
 * at the checkout's own workspaces. Returns how it was done.
 */
export async function cloneNodeModules(
  exec: Exec,
  repoDir: string,
  checkout: string,
  timeoutMs = 600_000,
): Promise<"present" | "cloned" | "copied" | "missing"> {
  const target = join(checkout, "node_modules");
  if (existsSync(target)) return "present";
  const source = join(repoDir, "node_modules");
  if (!existsSync(source)) return "missing";
  const env = { PATH: process.env.PATH ?? "" };
  const clone = process.platform === "darwin" ? ["-c", "-R"] : ["-R", "--reflink=auto"];
  const cloned = await exec("cp", [...clone, source, target], { cwd: checkout, env, timeoutMs });
  if (cloned.exitCode === 0) return "cloned";
  rmSync(target, { recursive: true, force: true });
  const copied = await exec("cp", ["-R", source, target], { cwd: checkout, env, timeoutMs });
  if (copied.exitCode === 0) return "copied";
  rmSync(target, { recursive: true, force: true });
  throw new Error(`could not copy node_modules: ${tail(copied.stderr, 1000)}`);
}

/** Makes sure the checkout can build: a clone of the main `node_modules`, or `npm ci` without one. */
export async function prepareCheckout(
  deps: Pick<JudgeDeps, "exec" | "checkTimeoutMs">,
  env: NodeJS.ProcessEnv,
  repoDir: string,
  checkout: string,
  signal?: AbortSignal,
): Promise<CheckResult> {
  try {
    const how = await cloneNodeModules(deps.exec, repoDir, checkout, deps.checkTimeoutMs);
    if (how !== "missing")
      return { name: "dependencies", passed: true, summary: `node_modules ${how}` };
  } catch (error) {
    return {
      name: "dependencies",
      passed: false,
      summary: error instanceof Error ? error.message : String(error),
    };
  }
  const result = await deps.exec("npm", ["ci"], {
    cwd: checkout,
    env,
    timeoutMs: deps.checkTimeoutMs,
    ...(signal === undefined ? {} : { signal }),
  });
  return {
    name: "dependencies",
    passed: result.exitCode === 0,
    summary: result.exitCode === 0 ? "npm ci" : `npm ci failed: ${tail(result.stderr, 2000)}`,
  };
}

/** One thrown value as text: an error's message, a primitive as is, an object as JSON. */
function describe(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return value.toString();
  if (typeof value === "object") return JSON.stringify(value);
  return typeof value;
}

/**
 * An error's message on one line, with its causes (fetch hides the real reason, such as
 * ECONNREFUSED, in `cause`), cut to `max` characters, for a check's summary. Pure.
 */
export function errorDetail(error: unknown, max = 400): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 4; depth += 1) {
    const text = describe(current);
    if (text !== "" && !parts.includes(text)) parts.push(text);
    current = current instanceof Error ? current.cause : undefined;
  }
  const line = parts.join(": ").replaceAll(/\s+/g, " ").trim() || "unknown error";
  return line.length > max ? `${line.slice(0, max)}...` : line;
}

/** Replays the incident's attack against a running shop; passes when the shop now stops it. */
export async function replayAttack(
  replayer: Replayer,
  spot: WeakSpot,
  signals: IncidentSignals,
): Promise<CheckResult> {
  const plan = attackPlan(spot, signals);
  await replayer.sequence(plan.setup);
  const attack = attackStopped(await replayer.sequence(plan.attack));
  return attack.stopped
    ? { name: "attack replay", passed: true, summary: attack.summary }
    : {
        name: "attack replay",
        passed: false,
        summary: `the attack still gets through: ${attack.summary}`,
      };
}

/** Replays the recorded student rush; passes when every student still gets through. */
export async function replayRush(
  replayer: Replayer,
  rush: readonly RequestLogLine[],
): Promise<CheckResult> {
  const result = rushPassed(await replayer.byVisitor(rushPlan(rush)));
  return result.passed
    ? { name: "student rush replay", passed: true, summary: result.summary }
    : {
        name: "student rush replay",
        passed: false,
        summary: `the fix blocks real students: ${result.summary}`,
      };
}

/** The changed files inside the fix scope that are still in the checkout (not deleted). */
export function filesToFormat(checkout: string, changed: readonly string[]): string[] {
  return [...new Set(changed)].filter(
    (file) => file.startsWith(FIX_SCOPE) && existsSync(join(checkout, file)),
  );
}

/**
 * Runs the Judge's checks in order on a clean checkout and stops at the first that fails: scope,
 * dependencies, format (on the changed files), the project's checks, then the replays. Plain code,
 * no AI. Everything shares one deadline; each check and each replay request has its own too.
 */
export async function judge(deps: JudgeDeps, input: JudgeInput): Promise<JudgeVerdict> {
  const results: CheckResult[] = [];
  const fail = (result: CheckResult, output: string): JudgeVerdict => {
    results.push(result);
    return {
      passed: false,
      results,
      failure: `${result.name} failed: ${result.summary}\n${output}`.trim(),
    };
  };

  const scope = scopeCheck(input.changedFiles, input.ignoredFiles);
  if (!scope.passed) return fail(scope, "");
  results.push(scope);

  const deadline = AbortSignal.timeout(
    deps.deadlineMs ?? deps.checkTimeoutMs * (deps.checks.length + 3),
  );
  const home = mkdtempSync(join(tmpdir(), "nw-judge-home-"));
  const env = checkEnv(deps.env, home);
  try {
    const prepared = await prepareCheckout(deps, env, input.repoDir, input.checkout, deadline);
    if (!prepared.passed) return fail(prepared, "");
    results.push(prepared);

    const toFormat = filesToFormat(input.checkout, input.changedFiles);
    const checks =
      toFormat.length === 0
        ? deps.checks
        : [(deps.formatCheck ?? formatCheck)(toFormat), ...deps.checks];
    if (toFormat.length === 0)
      results.push({ name: "format", passed: true, summary: "no changed files left to check" });

    for (const check of checks) {
      const run = await deps.exec(check.command, check.args, {
        cwd: input.checkout,
        env,
        timeoutMs: deps.checkTimeoutMs,
        signal: deadline,
      });
      const passed = run.exitCode === 0 && !run.timedOut && run.cancelled !== true;
      let summary = `exit ${String(run.exitCode)}`;
      if (run.timedOut) summary = "timed out";
      else if (run.cancelled === true) summary = "the Judge ran out of time";
      if (!passed)
        return fail({ name: check.name, passed, summary }, checkOutput(run.stdout, run.stderr));
      results.push({ name: check.name, passed, summary });
    }

    let shop;
    try {
      shop = await deps.launchShop(input.checkout);
    } catch (error) {
      return fail(
        {
          name: "replay",
          passed: false,
          summary: `the fixed demo shop did not start: ${errorDetail(error)}`,
        },
        error instanceof Error ? error.message : String(error),
      );
    }
    try {
      const replayer = new Replayer(shop.url, {
        signal: deadline,
        requestTimeoutMs: deps.requestTimeoutMs ?? 10_000,
      });
      const attack = await replayAttack(replayer, input.spot, input.signals);
      if (!attack.passed) return fail(attack, "");
      results.push(attack);
      const rush = await replayRush(replayer, input.rush);
      if (!rush.passed) return fail(rush, "");
      results.push(rush);
    } catch (error) {
      return fail(
        {
          name: "replay",
          passed: false,
          summary: `a replay request failed or timed out: ${errorDetail(error)}`,
        },
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      await shop.close();
    }
    return { passed: true, results };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
