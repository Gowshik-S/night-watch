import type { TrafficPattern } from "@night-watch/shared";
import { RateLimiter, RequestBudget, Semaphore, sleep } from "./limiter.js";
import type { TrafficOptions } from "./options.js";
import { planWave } from "./patterns.js";
import { createRng, deriveSeed } from "./rng.js";
import { type FetchLike, type RunContext, type WaveResult, runWave } from "./runner.js";
import { planSchedule, type ScheduledWave } from "./schedule.js";
import { appendTruth } from "./truth.js";

export interface RunDeps {
  readonly fetch?: FetchLike;
  readonly signal?: AbortSignal;
  /** Called after each wave, for progress output. */
  readonly onWave?: (result: WaveResult) => void;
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

export function waveId(seed: number, index: number, pattern: TrafficPattern): string {
  return `wave-${String(seed)}-${String(index)}-${pattern}`;
}

/**
 * Runs the planned waves in order, writing one truth line per wave that sent anything.
 * Stops early on the request budget or when `signal` aborts.
 */
export async function runTraffic(
  options: TrafficOptions,
  deps: RunDeps = {},
): Promise<WaveResult[]> {
  const signal = deps.signal ?? new AbortController().signal;
  const ctx: RunContext = {
    target: options.target,
    fetch: deps.fetch ?? ((url, init) => fetch(url, init)),
    limiter: new RateLimiter(options.maxRps),
    concurrency: new Semaphore(options.concurrency),
    budget: new RequestBudget(options.maxRequests),
    signal,
  };
  const results: WaveResult[] = [];
  const startedAt = Date.now();
  for (const [index, wave] of planRun(options).entries()) {
    try {
      await sleep(wave.startMs - (Date.now() - startedAt), signal);
    } catch {
      break;
    }
    const rng = createRng(deriveSeed(options.seed, `wave-${String(index)}`));
    const plan = planWave(wave.pattern, rng, {
      durationMs: wave.durationMs,
      intensity: wave.intensity,
    });
    const result = await runWave(
      waveId(options.seed, index, wave.pattern),
      plan,
      wave.durationMs,
      ctx,
    );
    if (result.sent + result.failed > 0) appendTruth(options.logDir, result.truth);
    results.push(result);
    deps.onWave?.(result);
    if (result.stopped === "aborted" || result.stopped === "budget") break;
  }
  return results;
}
