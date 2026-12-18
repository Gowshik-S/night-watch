import { describe, expect, it } from "vitest";
import { estimateCostSaved, trapPath } from "./cost.js";
import type { VisitorTraffic } from "./records.js";

/** One visitor's traffic, all in one single-path window. */
function visitor(
  subject: string,
  path: string,
  counts: { requests: number; limited?: number; durationMs: number; bytes: number },
): VisitorTraffic {
  return {
    subject,
    requests: counts.requests,
    limited: counts.limited ?? 0,
    durationMs: counts.durationMs,
    resBytes: counts.bytes,
    reqBytes: 0,
    pathCounts: { [path]: counts.requests },
    windows: [
      {
        requests: counts.requests,
        durationMs: counts.durationMs,
        bytes: counts.bytes,
        pathCounts: { [path]: counts.requests },
      },
    ],
  };
}

describe("estimateCostSaved", () => {
  it("counts trapped requests at the shop's average for their path", () => {
    const traffic = [
      visitor("shopper", "/shops", { requests: 100, durationMs: 2_000, bytes: 1_000_000 }),
      visitor("other", "/upload", { requests: 10, durationMs: 10_000, bytes: 0 }),
    ];
    const saved = estimateCostSaved(traffic, [
      { path: "/shops?page=2" },
      { path: "/shops" },
      { path: "/never-seen" },
    ]);
    expect(saved).toMatchObject({ blocked_requests: 0, trapped_requests: 3 });
    // Two at /shops (20 ms, 10 kB each) and one at the site average (110 requests: 12 s, 1 MB).
    expect(saved.compute_seconds).toBe(0.1);
    expect(saved.megabytes).toBe(0.03);
  });

  it("leaves trapped visitors' tarpit-slowed traffic out of the averages", () => {
    const traffic = [
      visitor("shopper", "/shops", { requests: 10, durationMs: 100, bytes: 0 }),
      visitor("scan-9", "/shops", { requests: 10, limited: 5, durationMs: 15_000, bytes: 0 }),
    ];
    const trapped = new Set(["scan-9"]);
    expect(estimateCostSaved(traffic, [{ path: "/shops" }], trapped).compute_seconds).toBe(0.1);
    // Counted in, the tarpit makes /shops look 75 times as costly: (5 + 1) x 755 ms.
    expect(estimateCostSaved(traffic, [{ path: "/shops" }]).compute_seconds).toBe(4.5);
  });

  it("says nothing was saved without blocked or trapped requests", () => {
    expect(estimateCostSaved([])).toMatchObject({
      blocked_requests: 0,
      trapped_requests: 0,
      compute_seconds: 0,
      megabytes: 0,
    });
    expect(trapPath("?x=1")).toBe("/");
    expect(trapPath("/a?b")).toBe("/a");
  });
});
