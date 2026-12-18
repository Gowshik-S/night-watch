import { existsSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";
import type { RequestLogLine } from "@night-watch/shared";
import type { IncidentSignals } from "../sentinel/signals.js";
import { tail, type Exec } from "./exec.js";
import { attackPlan, attackStopped, Replayer, rushPassed, rushPlan } from "./replay.js";
import type { ShopLauncher } from "./shop-launcher.js";
import type { WeakSpot } from "./weak-spots.js";

export interface JudgeCheck {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
}

/** The project's own checks, in order. `build` also builds the demo shop the replays start. */
export const DEFAULT_CHECKS: readonly JudgeCheck[] = [
  { name: "lint", command: "npm", args: ["run", "lint"] },
  { name: "typecheck", command: "npm", args: ["run", "typecheck"] },
  { name: "tests", command: "npm", args: ["test"] },
  { name: "build", command: "npm", args: ["run", "build"] },
];

/** The only folder a fix may change. */
export const FIX_SCOPE = "demo-shop/";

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
  readonly launchShop: ShopLauncher;
  readonly checkTimeoutMs: number;
  /** The environment the checks run with: no secrets, offline-safe. */
  readonly env: NodeJS.ProcessEnv;
}

export interface JudgeInput {
  readonly repoDir: string;
  readonly worktree: string;
  readonly spot: WeakSpot;
  readonly signals: IncidentSignals;
  readonly rush: readonly RequestLogLine[];
  /** Files the branch changed since its base. */
  readonly changedFiles: readonly string[];
}

/** The checks' environment: PATH, HOME and temp folders only, so no secret reaches a test. */
export function checkEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG"];
  const out: NodeJS.ProcessEnv = { CI: "1" };
  for (const key of keep) if (env[key] !== undefined) out[key] = env[key];
  return out;
}

/** Files outside the demo shop, which a fix must not touch. */
export function outOfScope(files: readonly string[]): string[] {
  return files.filter((file) => !file.startsWith(FIX_SCOPE));
}

/**
 * Gives the worktree a `node_modules` without installing anything: a real folder of links to the
 * main checkout's packages, except `@night-watch`, whose links point at the worktree's own
 * workspaces (so builds and tests use the fixed code). Returns how it was done.
 */
export function linkNodeModules(
  repoDir: string,
  worktree: string,
): "present" | "linked" | "missing" {
  const target = join(worktree, "node_modules");
  if (existsSync(target)) return "present";
  const source = join(repoDir, "node_modules");
  if (!existsSync(source)) return "missing";
  mkdirSync(target);
  for (const entry of readdirSync(source)) {
    if (entry === "@night-watch" || entry === ".package-lock.json") continue;
    symlinkSync(join(source, entry), join(target, entry));
  }
  const ours = join(source, "@night-watch");
  if (existsSync(ours)) {
    mkdirSync(join(target, "@night-watch"));
    for (const name of readdirSync(ours)) {
      const workspace = join(worktree, name);
      if (existsSync(workspace))
        symlinkSync(
          relative(join(target, "@night-watch"), workspace),
          join(target, "@night-watch", name),
        );
    }
  }
  return "linked";
}

/** Makes sure the worktree can build: links the main `node_modules`, or runs `npm ci` without one. */
export async function prepareWorktree(
  deps: Pick<JudgeDeps, "exec" | "env" | "checkTimeoutMs">,
  repoDir: string,
  worktree: string,
): Promise<CheckResult> {
  const how = linkNodeModules(repoDir, worktree);
  if (how !== "missing")
    return { name: "dependencies", passed: true, summary: `node_modules ${how}` };
  const result = await deps.exec("npm", ["ci"], {
    cwd: worktree,
    env: deps.env,
    timeoutMs: deps.checkTimeoutMs,
  });
  return {
    name: "dependencies",
    passed: result.exitCode === 0,
    summary: result.exitCode === 0 ? "npm ci" : `npm ci failed: ${tail(result.stderr, 2000)}`,
  };
}

/** Runs the Judge's checks in order and stops at the first that fails. Plain code, no AI. */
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

  const strays = outOfScope(input.changedFiles);
  if (input.changedFiles.length === 0)
    return fail({ name: "scope", passed: false, summary: "the fix changed no files" }, "");
  if (strays.length > 0)
    return fail(
      {
        name: "scope",
        passed: false,
        summary: `changed files outside ${FIX_SCOPE}: ${strays.join(", ")}`,
      },
      "",
    );
  results.push({
    name: "scope",
    passed: true,
    summary: `${String(input.changedFiles.length)} files in ${FIX_SCOPE}`,
  });

  const prepared = await prepareWorktree(deps, input.repoDir, input.worktree);
  if (!prepared.passed) return fail(prepared, "");
  results.push(prepared);

  for (const check of deps.checks) {
    const run = await deps.exec(check.command, check.args, {
      cwd: input.worktree,
      env: deps.env,
      timeoutMs: deps.checkTimeoutMs,
    });
    const passed = run.exitCode === 0 && !run.timedOut;
    const summary = run.timedOut ? "timed out" : `exit ${String(run.exitCode)}`;
    if (!passed)
      return fail(
        { name: check.name, passed, summary },
        tail(`${run.stdout}\n${run.stderr}`, 6000),
      );
    results.push({ name: check.name, passed, summary });
  }

  let shop;
  try {
    shop = await deps.launchShop(input.worktree);
  } catch (error) {
    return fail(
      { name: "replay", passed: false, summary: "the fixed demo shop did not start" },
      error instanceof Error ? error.message : String(error),
    );
  }
  try {
    const replayer = new Replayer(shop.url);
    const plan = attackPlan(input.spot, input.signals);
    await replayer.sequence(plan.setup);
    const attack = attackStopped(await replayer.sequence(plan.attack));
    if (!attack.stopped)
      return fail(
        {
          name: "attack replay",
          passed: false,
          summary: `the attack still gets through: ${attack.summary}`,
        },
        "",
      );
    results.push({ name: "attack replay", passed: true, summary: attack.summary });
    const rush = rushPassed(await replayer.byVisitor(rushPlan(input.rush)));
    if (!rush.passed)
      return fail(
        {
          name: "student rush replay",
          passed: false,
          summary: `the fix blocks real students: ${rush.summary}`,
        },
        "",
      );
    results.push({ name: "student rush replay", passed: true, summary: rush.summary });
  } finally {
    await shop.close();
  }
  return { passed: true, results };
}
