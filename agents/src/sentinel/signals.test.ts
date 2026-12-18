import { describe, expect, it } from "vitest";
import { logLine, signals, testThresholds } from "../testing/support.js";
import { OTHER_PATHS, aggregate, capPaths, emptyCounts, pathKind, sumInto } from "./aggregate.js";
import { detectTriggers, mergeTriggers } from "./detect.js";
import { summarizeEvidence } from "./evidence.js";
import { computeSignals, journeyStages, looksLikeJourney, userAgentMix } from "./signals.js";

const t = testThresholds().sentinel;
const decoys = new Set(t.decoyPaths);

describe("aggregate", () => {
  it("sorts requests into journey stages, decoys and other paths", () => {
    expect(pathKind({ method: "GET", path: "/shops" }, decoys)).toBe("browse");
    expect(pathKind({ method: "POST", path: "/auth/login" }, decoys)).toBe("account");
    expect(pathKind({ method: "POST", path: "/auth/register" }, decoys)).toBe("account");
    expect(pathKind({ method: "POST", path: "/upload" }, decoys)).toBe("upload");
    expect(pathKind({ method: "POST", path: "/orders" }, decoys)).toBe("order");
    expect(pathKind({ method: "GET", path: "/.env" }, decoys)).toBe("decoy");
    expect(pathKind({ method: "GET", path: "/orders" }, decoys)).toBe("other");
    // Scanners vary the spelling and ask for files inside decoy folders: still decoys.
    for (const path of ["/wp-admin/", "/.git/HEAD", "/phpMyAdmin/", "/.ENV", "//backup.sql"])
      expect(pathKind({ method: "GET", path }, decoys), path).toBe("decoy");
    expect(pathKind({ method: "GET", path: "/.github" }, decoys)).toBe("other");
  });

  it("makes one row per visitor and per address per bucket", () => {
    const rows = aggregate(
      [
        logLine({ ts: "2026-12-18T02:00:00.100Z", visitor_id: "v-a", address: "net-1" }),
        logLine({
          ts: "2026-12-18T02:00:00.900Z",
          visitor_id: "v-b",
          address: "net-1",
          method: "POST",
          path: "/auth/login",
          status: 401,
        }),
        logLine({
          ts: "2026-12-18T02:00:01.200Z",
          visitor_id: "v-a",
          address: "net-1",
          status: 429,
          outcome: "limited",
        }),
      ],
      1_000,
      t.decoyPaths,
    );
    expect(rows.map((r) => [r.windowStartMs % 10_000, r.subjectKind, r.subject])).toEqual([
      [0, "address", "net-1"],
      [0, "visitor", "v-a"],
      [0, "visitor", "v-b"],
      [1_000, "address", "net-1"],
      [1_000, "visitor", "v-a"],
    ]);
    expect(rows[0]).toMatchObject({
      requests: 2,
      failedLogins: 1,
      loginAttempts: 1,
      errors: 1,
      browse: 1,
      account: 1,
    });
    expect(rows[4]).toMatchObject({ requests: 0, limited: 1 });
  });

  it("keeps only the busiest paths of a row", () => {
    const counts = Object.fromEntries(
      Array.from({ length: 25 }, (_, i) => [`/p${String(i)}`, i + 1]),
    );
    const capped = capPaths(counts, 20);
    expect(Object.keys(capped)).toHaveLength(21);
    expect(capped[OTHER_PATHS]).toBe(1 + 2 + 3 + 4 + 5);
  });

  it("sums counts, taking the maximum duration", () => {
    const a = { ...emptyCounts(), requests: 2, maxDurationMs: 5, pathCounts: { "/x": 2 } };
    const b = { ...emptyCounts(), requests: 3, maxDurationMs: 9, pathCounts: { "/x": 1, "/y": 2 } };
    expect(sumInto(sumInto(emptyCounts(), a), b)).toMatchObject({
      requests: 5,
      maxDurationMs: 9,
      pathCounts: { "/x": 3, "/y": 2 },
    });
  });
});

describe("signals", () => {
  it("counts journey stages and tells browsing from hammering", () => {
    const journey = { ...emptyCounts(), requests: 5, browse: 2, account: 2, uploads: 1 };
    expect(journeyStages(journey)).toBe(3);
    expect(looksLikeJourney(journey, t)).toBe(true);
    expect(looksLikeJourney({ ...journey, requests: 500 }, t)).toBe(false);
    expect(looksLikeJourney({ ...journey, decoyHits: 1 }, t)).toBe(false);
    expect(looksLikeJourney({ ...emptyCounts(), requests: 3, browse: 3 }, t)).toBe(false);
  });

  it("names the user agent of most requests, or mixed", () => {
    expect(userAgentMix({ uaBrowser: 0, uaScript: 0, uaUnknown: 0 })).toBe("unknown");
    expect(userAgentMix({ uaBrowser: 9, uaScript: 1, uaUnknown: 0 })).toBe("browser");
    expect(userAgentMix({ uaBrowser: 0, uaScript: 9, uaUnknown: 1 })).toBe("script");
    expect(userAgentMix({ uaBrowser: 1, uaScript: 0, uaUnknown: 9 })).toBe("unknown");
    expect(userAgentMix({ uaBrowser: 5, uaScript: 5, uaUnknown: 0 })).toBe("mixed");
  });

  it("computes an empty subject without dividing by zero", () => {
    const s = computeSignals("address", emptyCounts(), new Map(), t);
    expect(s).toMatchObject({
      requests: 0,
      rps: 0,
      error_ratio: 0,
      visitors: 1,
      browse_share: 0,
      top_path: null,
      avg_duration_ms: 0,
    });
  });

  it("picks the top path, breaking ties by name", () => {
    const counts = {
      ...emptyCounts(),
      requests: 4,
      pathCounts: { "/b": 2, "/a": 2, [OTHER_PATHS]: 9 },
    };
    expect(computeSignals("visitor", counts, new Map([["v", counts]]), t).top_path).toBe("/a");
  });
});

describe("detectTriggers", () => {
  it("flags a fast visitor, failed logins, decoys and errors", () => {
    expect(detectTriggers("visitor", signals({ rps: 10 }), t)).toEqual(["high_rate"]);
    expect(
      detectTriggers(
        "visitor",
        signals({ rps: 0.1, failed_logins: 9, decoy_hits: 1, errors: 20, error_ratio: 0.9 }),
        t,
      ),
    ).toEqual(["failed_logins", "decoy_hits", "many_errors"]);
    expect(detectTriggers("visitor", signals({ rps: 0.1 }), t)).toEqual([]);
  });

  it("judges an address only when several visitors share it", () => {
    expect(detectTriggers("address", signals({ visitors: 1, rps: 100 }), t)).toEqual([]);
    expect(
      detectTriggers("address", signals({ visitors: 3, rps: 100, top_visitor_share: 0.3 }), t),
    ).toEqual(["busy_address"]);
    // One visitor making most of the traffic: its own incident covers it.
    expect(
      detectTriggers("address", signals({ visitors: 3, rps: 100, top_visitor_share: 0.9 }), t),
    ).toEqual([]);
    expect(detectTriggers("address", signals({ visitors: 40, rps: 1 }), t)).toEqual([
      "many_visitors",
    ]);
  });

  it("merges trigger lists in a fixed order", () => {
    expect(mergeTriggers(["decoy_hits"], ["high_rate", "decoy_hits"])).toEqual([
      "high_rate",
      "decoy_hits",
    ]);
  });
});

describe("summarizeEvidence", () => {
  it("describes the numbers in plain words, without naming the subject", () => {
    const text = summarizeEvidence("visitor", signals(), ["high_rate"]);
    expect(text).toBe(
      "One visitor: 100 requests in 10 s (10/s), 1 paths, top path /shops at 100%, script user agent, 0 failed logins, 0 decoy hits, 0 errors, avg 5 ms. Flagged for: high request rate.",
    );
    expect(
      summarizeEvidence(
        "address",
        signals({ visitors: 4, browse_share: 0.75, top_path: null }),
        [],
      ),
    ).toMatch(/^One shared address with 4 visitors \(75% on shop journeys\).*no top path.*ms\.$/);
  });
});
