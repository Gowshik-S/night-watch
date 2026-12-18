import type { TrapRequest } from "../sentinel/trap-reader.js";
import type { VisitorTraffic } from "./records.js";

/** The estimated server work the night's limits saved. Always an estimate, and labelled as one. */
export interface CostSaved {
  readonly estimate: true;
  /** Requests a limit turned away (429) during the night. */
  readonly blocked_requests: number;
  /** Requests trapped visitors sent the trap app instead of the shop (`trap_requests`). */
  readonly trapped_requests: number;
  /** Server time those requests would have taken, in seconds. */
  readonly compute_seconds: number;
  /** Bytes they would have moved, in megabytes. */
  readonly megabytes: number;
  readonly method: string;
}

interface Averages {
  readonly ms: number;
  readonly bytes: number;
}

export const COST_METHOD =
  "blocked and trapped requests × the measured average time and bytes per request on the path each visitor was hitting";

/** The path part of a trap-app URL, as the demo shop logs paths (no query string). */
export function trapPath(url: string): string {
  const path = url.split("?", 1)[0] ?? "/";
  return path === "" ? "/" : path;
}

function average(requests: number, durationMs: number, bytes: number): Averages | undefined {
  return requests > 0 ? { ms: durationMs / requests, bytes: bytes / requests } : undefined;
}

/** Exact per-path averages, from windows in which a visitor hit only one path. */
export function pathAverages(traffic: readonly VisitorTraffic[]): Map<string, Averages> {
  const totals = new Map<string, { requests: number; ms: number; bytes: number }>();
  for (const visitor of traffic) {
    for (const window of visitor.windows) {
      const paths = Object.keys(window.pathCounts);
      if (paths.length !== 1 || window.requests === 0) continue;
      const path = paths[0] ?? "";
      const total = totals.get(path) ?? { requests: 0, ms: 0, bytes: 0 };
      totals.set(path, {
        requests: total.requests + window.requests,
        ms: total.ms + window.durationMs,
        bytes: total.bytes + window.bytes,
      });
    }
  }
  const result = new Map<string, Averages>();
  for (const [path, t] of totals) {
    const avg = average(t.requests, t.ms, t.bytes);
    if (avg !== undefined) result.set(path, avg);
  }
  return result;
}

function topPath(counts: Readonly<Record<string, number>>): string | undefined {
  let best: [string, number] | undefined;
  for (const entry of Object.entries(counts))
    if (best === undefined || entry[1] > best[1]) best = entry;
  return best?.[0];
}

const round = (value: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

/**
 * Estimates the work saved by limited (429) and trapped requests. A trapped visitor's own traffic
 * (`trapped`) is left out of the averages: the shop logs its trapped requests with the trap's
 * tarpit delay, which is not the shop's work. Pure.
 */
export function estimateCostSaved(
  traffic: readonly VisitorTraffic[],
  trapRequests: readonly Pick<TrapRequest, "path">[] = [],
  trapped: ReadonlySet<string> = new Set(),
): CostSaved {
  const shop = traffic.filter((v) => !trapped.has(v.subject));
  const byPath = pathAverages(shop);
  const site = average(
    shop.reduce((n, v) => n + v.requests, 0),
    shop.reduce((n, v) => n + v.durationMs, 0),
    shop.reduce((n, v) => n + v.reqBytes + v.resBytes, 0),
  );
  let blocked = 0;
  let ms = 0;
  let bytes = 0;
  for (const visitor of traffic) {
    if (visitor.limited === 0) continue;
    const path = topPath(visitor.pathCounts);
    const own = trapped.has(visitor.subject)
      ? undefined
      : average(visitor.requests, visitor.durationMs, visitor.reqBytes + visitor.resBytes);
    const avg = (path === undefined ? undefined : byPath.get(path)) ?? own ?? site;
    blocked += visitor.limited;
    ms += visitor.limited * (avg?.ms ?? 0);
    bytes += visitor.limited * (avg?.bytes ?? 0);
  }
  for (const request of trapRequests) {
    const avg = byPath.get(trapPath(request.path)) ?? site;
    ms += avg?.ms ?? 0;
    bytes += avg?.bytes ?? 0;
  }
  return {
    estimate: true,
    blocked_requests: blocked,
    trapped_requests: trapRequests.length,
    compute_seconds: round(ms / 1000, 1),
    megabytes: round(bytes / 1_000_000, 2),
    method: COST_METHOD,
  };
}
