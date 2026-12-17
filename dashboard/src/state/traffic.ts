/**
 * Live traffic: requests per second, built from Sentinel's `traffic_windows` rows (address rows
 * only, so each request counts once). Rows are append-only and merged by adding, so the result does
 * not depend on how the rows were paged.
 */
import type { DashboardState, TrafficPoint } from "./types.js";

export interface TrafficRow {
  readonly id: number;
  readonly windowStartMs: number;
  readonly windowMs: number;
  readonly requests: number;
}

/** How much traffic history the chart keeps, counted back from the newest second. */
export const TRAFFIC_HORIZON_MS = 15 * 60_000;
const SECOND = 1000;

/** Spreads one row's requests evenly over the seconds its window covers. */
export function rowToSeconds(row: TrafficRow): TrafficPoint[] {
  const seconds = Math.max(1, Math.round(row.windowMs / SECOND));
  const start = Math.floor(row.windowStartMs / SECOND) * SECOND;
  const perSecond = row.requests / seconds;
  return Array.from({ length: seconds }, (_, i) => ({
    atMs: start + i * SECOND,
    requests: perSecond,
  }));
}

export function applyTraffic(state: DashboardState, rows: readonly TrafficRow[]): DashboardState {
  const fresh = rows.filter((row) => row.id > state.trafficCursor);
  if (fresh.length === 0) return state;
  const buckets = new Map<number, number>(state.traffic.map((p) => [p.atMs, p.requests]));
  for (const point of fresh.flatMap(rowToSeconds)) {
    buckets.set(point.atMs, (buckets.get(point.atMs) ?? 0) + point.requests);
  }
  const newest = Math.max(...buckets.keys());
  const traffic = [...buckets.entries()]
    .filter(([atMs]) => atMs > newest - TRAFFIC_HORIZON_MS)
    .sort(([a], [b]) => a - b)
    .map(([atMs, requests]) => ({ atMs, requests }));
  return {
    ...state,
    traffic,
    trafficCursor: Math.max(state.trafficCursor, ...fresh.map((row) => row.id)),
  };
}
