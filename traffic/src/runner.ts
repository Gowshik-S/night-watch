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
  /** Aborts on SIGINT/SIGTERM. */
  readonly signal: AbortSignal;
}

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
  readonly statuses: Readonly<Record<string, number>>;
  readonly stopped: StopReason;
}

interface Stats {
  sent: number;
  failed: number;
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

async function send(
  visitor: VisitorPlan,
  request: PlannedRequest,
  ctx: RunContext,
  signal: AbortSignal,
  stats: Stats,
) {
  try {
    const response = await ctx.fetch(
      new URL(request.path, ctx.target),
      buildInit(visitor, request, signal),
    );
    await response.arrayBuffer();
    stats.sent += 1;
    stats.active.add(visitor.visitorId);
    const key = String(response.status);
    stats.statuses[key] = (stats.statuses[key] ?? 0) + 1;
  } catch (error) {
    if (signal.aborted) throw error;
    stats.failed += 1;
    stats.active.add(visitor.visitorId);
  }
}

async function runVisitor(
  visitor: VisitorPlan,
  ctx: RunContext,
  signal: AbortSignal,
  stats: Stats,
  stopWave: () => void,
): Promise<void> {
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
        await send(visitor, request, ctx, signal, stats);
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
  const stopWave = (): void => {
    wave.abort();
  };
  const deadline = setTimeout(stopWave, durationMs);
  ctx.signal.addEventListener("abort", stopWave, { once: true });
  if (ctx.signal.aborted) stopWave();
  const stats: Stats = { sent: 0, failed: 0, budgetHit: false, statuses: {}, active: new Set() };
  try {
    await Promise.all(
      plan.visitors.map((visitor) => runVisitor(visitor, ctx, wave.signal, stats, stopWave)),
    );
  } finally {
    clearTimeout(deadline);
    ctx.signal.removeEventListener("abort", stopWave);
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
    statuses: stats.statuses,
    stopped: stopReason(ctx.signal.aborted, stats.budgetHit, wave.signal.aborted),
  };
}

export function stopReason(aborted: boolean, budgetHit: boolean, waveStopped: boolean): StopReason {
  if (aborted) return "aborted";
  if (budgetHit) return "budget";
  return waveStopped ? "deadline" : "completed";
}
