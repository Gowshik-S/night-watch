/**
 * Live traffic: requests per second, built from Sentinel's `traffic_windows` rows (address rows
 * only, so each request counts once). Rows are append-only and merged by adding, so the result does
 * not depend on how the rows were paged. Sentinel counts requests the shop turned away with 429
 * (`limited`) apart from the ones it served (`requests`); both are kept, so a slowed-down flood
 * still shows on the chart.
 */
import type { DashboardState, TrafficPoint } from "./types.js";

export interface TrafficRow {
  readonly id: number;
  readonly windowStartMs: number;
  readonly windowMs: number;
  /** Requests the shop served. */
  readonly requests: number;
  /** Requests the shop refused because a limit was in force. */
  readonly limited: number;
}

/** How much traffic history the chart keeps, counted back from the newest second. */
export const TRAFFIC_HORIZON_MS = 15 * 60_000;
/** The chart's bucket: one point per second of log time, at the start of that second. */
export const TRAFFIC_BUCKET_MS = 1000;
const SECOND = TRAFFIC_BUCKET_MS;

/** Spreads one row's requests evenly over the seconds its window covers. */
export function rowToSeconds(row: TrafficRow): TrafficPoint[] {
  const seconds = Math.max(1, Math.round(row.windowMs / SECOND));
  const start = Math.floor(row.windowStartMs / SECOND) * SECOND;
  const served = row.requests / seconds;
  const limited = row.limited / seconds;
  return Array.from({ length: seconds }, (_, i) => ({
    atMs: start + i * SECOND,
    requests: served,
    limited,
  }));
}

export function applyTraffic(state: DashboardState, rows: readonly TrafficRow[]): DashboardState {
  const fresh = rows.filter((row) => row.id > state.trafficCursor);
  if (fresh.length === 0) return state;
  const buckets = new Map<number, TrafficPoint>(state.traffic.map((p) => [p.atMs, p]));
  for (const point of fresh.flatMap(rowToSeconds)) {
    const before = buckets.get(point.atMs);
    buckets.set(point.atMs, {
      atMs: point.atMs,
      requests: (before?.requests ?? 0) + point.requests,
      limited: (before?.limited ?? 0) + point.limited,
    });
  }
  const newest = Math.max(...buckets.keys());
  const traffic = [...buckets.values()]
    .filter((point) => point.atMs > newest - TRAFFIC_HORIZON_MS)
    .sort((a, b) => a.atMs - b.atMs);
  return {
    ...state,
    traffic,
    trafficCursor: Math.max(state.trafficCursor, ...fresh.map((row) => row.id)),
  };
}
