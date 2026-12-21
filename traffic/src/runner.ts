import {
  EXPECTED_VERDICT,
  buildFakePdf,
  type WaveEndedLine,
  type WaveStartedLine,
} from "@night-watch/shared";
import { sleep, type RateLimiter, type RequestBudget, type Semaphore } from "./limiter.js";
import type { PlannedRequest, VisitorPlan, WavePlan } from "./patterns.js";

export type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;

export interface RunContext {
  readonly target: URL;
  readonly fetch: FetchLike;
  readonly limiter: RateLimiter;
  readonly concurrency: Semaphore;
  readonly budget: RequestBudget;
  /** Aborts on SIGINT/SIGTERM; requests in flight are cut at once. */
  readonly signal: AbortSignal;
  /**
   * How long requests in flight may still finish after a wave stops at its deadline or budget
   * (default `DRAIN_MS`); whatever is still open then is cut.
   */
  readonly drainMs?: number;
}

/** Default time requests in flight get to finish after a wave stops. */
export const DRAIN_MS = 5_000;

/** Which run and wave this is, for the truth lines. */
export interface WaveIdentity {
  readonly runId: string;
  readonly waveId: string;
}

export type StopReason = "completed" | "deadline" | "budget" | "aborted";

export interface WaveResult {
  /** The wave's `ended` truth line. */
  readonly truth: WaveEndedLine;
  /** Requests that got a response. */
  readonly sent: number;
  /** Requests that failed without a response (connection refused and similar). */
  readonly failed: number;
  /**
   * Requests cut while in flight (run aborted, or still open when the drain time ran out). The
   * target may or may not have answered and logged them, so they are counted on their own.
   */
  readonly cut: number;
  readonly statuses: Readonly<Record<string, number>>;
  readonly stopped: StopReason;
}

interface Stats {
  sent: number;
  failed: number;
  cut: number;
  budgetHit: boolean;
  readonly statuses: Record<string, number>;
  /** Visitors with at least one request that reached the network. */
  readonly active: Set<string>;
}

/** Headers and body for one planned request. */
export function buildInit(
  visitor: VisitorPlan,
  request: PlannedRequest,
  signal: AbortSignal,
): RequestInit {
  const headers: Record<string, string> = {
    "x-visitor-id": visitor.visitorId,
    "x-address-group": visitor.address,
    "user-agent": visitor.userAgent,
  };
  let body: string | Buffer | undefined;
  if (request.pdf !== undefined) {
    headers["content-type"] = "application/pdf";
    body = buildFakePdf(request.pdf.pages, request.pdf.bytes);
  } else if (request.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(request.json);
  }
  return {
    method: request.method,
    headers,
    signal,
    redirect: "manual",
    ...(body === undefined ? {} : { body }),
  };
}

/** The wave's two stop signals. */
interface WaveSignals {
  /** Stops starting new requests: the deadline, the budget or the run's signal. */
  readonly stop: AbortSignal;
  /** Cuts requests in flight: the run's signal, or the drain time running out after `stop`. */
  readonly cut: AbortSignal;
}

/**
 * Sends one request and counts it exactly once: `sent` once its whole response is read, `failed`
 * when it fails without one, `cut` when `signals.cut` stopped it mid-flight. Stopping the wave
 * does not cut a request already sent, so every request the target answered is counted as sent.
 */
async function send(
  visitor: VisitorPlan,
  request: PlannedRequest,
  ctx: RunContext,
  signals: WaveSignals,
  stats: Stats,
) {
  // Nothing new goes out once the wave has stopped.
  signals.stop.throwIfAborted();
  stats.active.add(visitor.visitorId);
  try {
    const response = await ctx.fetch(
      new URL(request.path, ctx.target),
      buildInit(visitor, request, signals.cut),
    );
    await response.arrayBuffer();
    stats.sent += 1;
    const key = String(response.status);
    stats.statuses[key] = (stats.statuses[key] ?? 0) + 1;
  } catch (error) {
    if (signals.cut.aborted) {
      stats.cut += 1;
      throw error;
    }
    stats.failed += 1;
  }
}

async function runVisitor(
  visitor: VisitorPlan,
  ctx: RunContext,
  signals: WaveSignals,
  stats: Stats,
  stopWave: () => void,
): Promise<void> {
  const signal = signals.stop;
  try {
    await sleep(visitor.startMs, signal);
    for (const request of visitor.requests) {
      await sleep(request.delayMs, signal);
      if (!ctx.budget.take()) {
        stats.budgetHit = true;
        stopWave();
        return;
      }
      await ctx.concurrency.run(async () => {
        await ctx.limiter.acquire(signal);
        await send(visitor, request, ctx, signals, stats);
      });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/** The `started` truth line for a wave. */
export function startedLine(
  identity: WaveIdentity,
  plan: WavePlan,
  startedAt: Date,
): WaveStartedLine {
  return {
    event: "started",
    run_id: identity.runId,
    wave_id: identity.waveId,
    pattern: plan.pattern,
    started_at: startedAt.toISOString(),
    address: plan.address,
    expected_verdict: EXPECTED_VERDICT[plan.pattern],
  };
}

/**
 * Sends one wave: every visitor runs its journey in parallel, within the global rate limit,
 * concurrency cap and request budget. Stops at `durationMs`, on the budget, or on the run's signal.
 * At the deadline or the budget no new request starts, and requests in flight get `drainMs` to
 * finish, so the counts match what the target saw; the run's signal cuts them at once.
 * `onStarted` gets the wave's `started` line before the first request.
 */
export async function runWave(
  identity: WaveIdentity,
  plan: WavePlan,
  durationMs: number,
  ctx: RunContext,
  onStarted?: (line: WaveStartedLine) => void,
): Promise<WaveResult> {
  const started = startedLine(identity, plan, new Date());
  onStarted?.(started);
  const wave = new AbortController();
  const cut = new AbortController();
  let drain: NodeJS.Timeout | undefined;
  const stopWave = (): void => {
    wave.abort();
    drain ??= setTimeout(() => {
      cut.abort();
    }, ctx.drainMs ?? DRAIN_MS);
  };
  const abortRun = (): void => {
    wave.abort();
    cut.abort();
  };
  const deadline = setTimeout(stopWave, durationMs);
  ctx.signal.addEventListener("abort", abortRun, { once: true });
  if (ctx.signal.aborted) abortRun();
  const stats: Stats = {
    sent: 0,
    failed: 0,
    cut: 0,
    budgetHit: false,
    statuses: {},
    active: new Set(),
  };
  const signals: WaveSignals = { stop: wave.signal, cut: cut.signal };
  try {
    await Promise.all(
      plan.visitors.map((visitor) => runVisitor(visitor, ctx, signals, stats, stopWave)),
    );
  } finally {
    clearTimeout(deadline);
    clearTimeout(drain);
    ctx.signal.removeEventListener("abort", abortRun);
  }
  // Only visitors that really sent something, in plan order.
  const visitorIds = [
    ...new Set(plan.visitors.map((v) => v.visitorId).filter((id) => stats.active.has(id))),
  ];
  return {
    truth: {
      ...started,
      event: "ended",
      ended_at: new Date().toISOString(),
      visitor_ids: visitorIds,
      sent: stats.sent,
      failed: stats.failed,
    },
    sent: stats.sent,
    failed: stats.failed,
    cut: stats.cut,
    statuses: stats.statuses,
    stopped: stopReason(ctx.signal.aborted, stats.budgetHit, wave.signal.aborted),
  };
}

export function stopReason(aborted: boolean, budgetHit: boolean, waveStopped: boolean): StopReason {
  if (aborted) return "aborted";
  if (budgetHit) return "budget";
  return waveStopped ? "deadline" : "completed";
}
