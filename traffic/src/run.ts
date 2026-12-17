import { randomBytes } from "node:crypto";
import type { TrafficPattern } from "@night-watch/shared";
import { RateLimiter, RequestBudget, Semaphore, sleep } from "./limiter.js";
import { MAX_REQUESTS_LIMIT, type TrafficOptions } from "./options.js";
import { AddressPool, planWave, requestCount, type WavePlan } from "./patterns.js";
import { createRng, deriveSeed } from "./rng.js";
import { type FetchLike, type RunContext, type WaveResult, runWave } from "./runner.js";
import { planSchedule, type ScheduledWave } from "./schedule.js";
import { appendTruth } from "./truth.js";

/** One wave of a run, planned in full before the run starts. */
export interface PreparedWave {
  readonly index: number;
  readonly wave: ScheduledWave;
  readonly waveId: string;
  readonly plan: WavePlan;
}

export interface PreparedRun {
  readonly runId: string;
  readonly waves: readonly PreparedWave[];
  /** Every request the plan holds (the rate cap and wave deadlines may send fewer). */
  readonly plannedRequests: number;
}

export interface BudgetDecision {
  /** The request budget the run uses. */
  readonly budget: number;
  readonly planned: number;
  /** Set when an explicit budget is below the plan. */
  readonly warning: string | undefined;
  /** True when `--strict` turns that warning into a refusal. */
  readonly refuse: boolean;
}

export interface RunDeps {
  readonly fetch?: FetchLike;
  readonly signal?: AbortSignal;
  /** Called after each wave, for progress output. */
  readonly onWave?: (result: WaveResult) => void;
  /** The plan to run; planned from the options (with a new run ID) when missing. */
  readonly prepared?: PreparedRun;
  /** The request budget; decided from the plan and the options when missing. */
  readonly budget?: number;
}

/** Headroom on top of the plan when no budget is given: 10% plus a few requests. */
export const BUDGET_HEADROOM = 1.1;
export const BUDGET_EXTRA = 10;

/** A random run ID, so wave IDs from different runs (even with the same seed) never collide. */
export function newRunId(): string {
  return `run-${randomBytes(4).toString("hex")}`;
}

/** The waves a run sends: one wave for `--pattern`, a seeded random sequence for `--schedule`. */
export function planRun(options: TrafficOptions): ScheduledWave[] {
  if (options.pattern !== undefined) {
    return [
      {
        pattern: options.pattern,
        startMs: 0,
        durationMs: options.durationMs,
        intensity: options.intensity,
      },
    ];
  }
  return planSchedule(
    createRng(deriveSeed(options.seed, "schedule")),
    options.durationMs,
    options.intensity,
  );
}

export function waveId(runId: string, index: number, pattern: TrafficPattern): string {
  return `${runId}-${String(index)}-${pattern}`;
}

/**
 * Plans every wave of the run up front, so the total is known before anything is sent. Every wave
 * gets addresses no other wave of the run uses. Deterministic for a seed (apart from the run ID).
 */
export function prepareRun(options: TrafficOptions, runId: string = newRunId()): PreparedRun {
  const addresses = new AddressPool(createRng(deriveSeed(options.seed, "addresses")));
  const waves = planRun(options).map((wave, index): PreparedWave => {
    const rng = createRng(deriveSeed(options.seed, `wave-${String(index)}`));
    const plan = planWave(wave.pattern, rng, {
      durationMs: wave.durationMs,
      intensity: wave.intensity,
      addresses,
    });
    return { index, wave, waveId: waveId(runId, index, wave.pattern), plan };
  });
  return {
    runId,
    waves,
    plannedRequests: waves.reduce((total, w) => total + requestCount(w.plan), 0),
  };
}

/**
 * The request budget: the explicit `--max-requests` when given (with a warning, or a refusal under
 * `--strict`, when it is below the plan), otherwise the plan plus headroom.
 */
export function decideBudget(
  planned: number,
  explicit: number | undefined,
  strict: boolean,
): BudgetDecision {
  if (explicit === undefined) {
    const budget = Math.min(
      MAX_REQUESTS_LIMIT,
      Math.ceil(planned * BUDGET_HEADROOM) + BUDGET_EXTRA,
    );
    return { budget, planned, warning: undefined, refuse: false };
  }
  if (explicit >= planned) return { budget: explicit, planned, warning: undefined, refuse: false };
  return {
    budget: explicit,
    planned,
    warning: `--max-requests ${String(explicit)} is below the ${String(planned)} requests planned, so the run will stop early`,
    refuse: strict,
  };
}

/**
 * Runs the planned waves in order. Each wave writes a `started` truth line before its first request
 * and an `ended` line when it stops. Stops early on the request budget or when `signal` aborts.
 */
export async function runTraffic(
  options: TrafficOptions,
  deps: RunDeps = {},
): Promise<WaveResult[]> {
  const signal = deps.signal ?? new AbortController().signal;
  const prepared = deps.prepared ?? prepareRun(options);
  const budget =
    deps.budget ??
    decideBudget(prepared.plannedRequests, options.maxRequests, options.strict).budget;
  const ctx: RunContext = {
    target: options.target,
    fetch: deps.fetch ?? ((url, init) => fetch(url, init)),
    limiter: new RateLimiter(options.maxRps),
    concurrency: new Semaphore(options.concurrency),
    budget: new RequestBudget(budget),
    signal,
  };
  const results: WaveResult[] = [];
  const startedAt = Date.now();
  for (const { wave, waveId: id, plan } of prepared.waves) {
    try {
      await sleep(wave.startMs - (Date.now() - startedAt), signal);
    } catch {
      break;
    }
    const result = await runWave(
      { runId: prepared.runId, waveId: id },
      plan,
      wave.durationMs,
      ctx,
      (line) => {
        appendTruth(options.truthDir, line);
      },
    );
    appendTruth(options.truthDir, result.truth);
    results.push(result);
    deps.onWave?.(result);
    if (result.stopped === "aborted" || result.stopped === "budget") break;
  }
  return results;
}
