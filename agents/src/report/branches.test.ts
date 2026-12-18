/** The morning report's less common paths: odd action states, fallbacks and missing files. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordAction } from "../db/actions.js";
import { appendEvent } from "../db/events.js";
import {
  attack,
  buildFixtureNight,
  decide,
  FIXTURE_NIGHT,
  FIXTURE_RULES,
  incident,
  limit,
  MIN,
  pollTrapLog,
  seedRealDecoyKeys,
  seedRealFixes,
  T0,
  trapLine,
} from "../testing/report-fixture.js";
import { cleanTempDirs, tempDir, testDb } from "../testing/support.js";
import { estimateCostSaved } from "./cost.js";
import { headlineOf, redeliverReport } from "./generate.js";
import { nightWindow } from "./night.js";
import { readNightRecords, type VisitorTraffic } from "./records.js";
import { buildNightSummary } from "./summary.js";
import { templateText } from "./template.js";
import { parseTruth, readTruth, TRUTH_FILE } from "./truth.js";
import { limitSeconds } from "./views.js";

afterEach(cleanTempDirs);

const NOW = T0 + 6 * 60 * MIN;
const window = () => nightWindow(FIXTURE_NIGHT, FIXTURE_RULES);

describe("timeline results and the agents' own mistakes", () => {
  it("describes every action state", () => {
    const { db } = testDb();
    const partly = incident(db, { subject: "p-1", address: "198.51.100.1", atMs: T0 });
    const d1 = decide(db, partly, 1, attack("flood"), "slow_down", 60, T0);
    limit(db, { incidentId: partly, decisionId: d1 }, "slow_down", "p-1", T0, 60, "expired");
    limit(db, { incidentId: partly, decisionId: d1 }, "slow_down", "p-2", T0, 60, "failed");
    const pending = incident(db, { subject: "q-1", address: "198.51.100.2", atMs: T0 + MIN });
    const d2 = decide(db, pending, 1, attack("flood"), "slow_down", 60, T0 + MIN);
    recordAction(
      db,
      {
        actionId: "nw-pending",
        incidentId: pending,
        decisionId: d2,
        kind: "slow_down",
        target: "q-1",
        status: "starting",
        expiresAtMs: T0 + 2 * MIN,
      },
      T0 + MIN,
    );
    const trapLater = incident(db, { subject: "r-1", address: "198.51.100.3", atMs: T0 + 2 * MIN });
    decide(db, trapLater, 1, attack("scan"), "trap", 60, T0 + 2 * MIN);
    const handed = incident(db, { subject: "e-1", address: "198.51.100.4", atMs: T0 + 3 * MIN });
    decide(db, handed, 1, attack("other"), "escalate", 0, T0 + 3 * MIN);
    incident(db, { subject: "u-1", address: "198.51.100.5", atMs: T0 + 4 * MIN });
    appendEvent(db, { type: "action_reapply_failed", incidentId: partly, data: {} }, T0 + 5 * MIN);
    appendEvent(db, { type: "workflow_failed", incidentId: handed, data: {} }, T0 + 5 * MIN);
    appendEvent(db, { type: "workflow_failed", incidentId: handed, data: {} }, T0 + 6 * MIN);
    appendEvent(db, { type: "action_reconciled", actionId: "nw-pending", data: {} }, T0 + 7 * MIN);

    const s = buildNightSummary(readNightRecords(db, window()), undefined, NOW);
    expect(s.timeline.map((e) => e.result)).toEqual([
      "1 visitor(s) slowed down for up to 60 s, 1 failed",
      "limit not applied",
      "trap not applied",
      "handed to you",
      "no decision yet",
    ]);
    expect(s.mistakes.items.map((m) => [m.kind, m.incident_id])).toEqual([
      ["action_failed", partly],
      ["limit_lost", partly],
      ["workflow_failed", handed],
    ]);
    expect(s.mistakes.items[2]).toMatchObject({ count: 2 });
    expect(s.needs_you.map((n) => n.kind)).toEqual(["escalated"]);
    expect(s.crash_resume.map((c) => c.text)).toContain(
      "Checked 1 half-finished limit(s) against the shop after a restart.",
    );
  });

  it("uses the decided duration when a limit's events are missing", () => {
    const action = {
      id: 1,
      actionId: "nw-x",
      decisionId: 1,
      incidentId: 1,
      kind: "slow_down" as const,
      target: "v",
      status: "done" as const,
      expiresAtMs: null,
      error: null,
    };
    expect(limitSeconds(action, [], 45, NOW)).toBe(45);
  });
});

describe("the template's optional lines", () => {
  it("mentions the trap's tries, decoy keys, fixes, pull requests and Tirion's cost", () => {
    const { db } = testDb();
    buildFixtureNight(db);
    seedRealFixes(db);
    seedRealDecoyKeys(db);
    pollTrapLog(db, [trapLine(T0 + 41 * MIN, "/admin/login")]);
    const s = buildNightSummary(readNightRecords(db, window()), undefined, NOW);
    const text = templateText(s);
    const body = (title: string) => text.sections.find((x) => x.title === title)?.body ?? "";
    expect(body("What happened")).toContain("logged 1 try (such as /admin/login)");
    expect(body("What happened")).toContain("Someone used a decoy key");
    expect(body("What happened")).toContain("Tirion fix for incident #4: pr_open.");
    expect(body("Needs you")).toContain("https://github.com/example/night-watch/pull/7");
    expect(body("Server cost saved")).toContain("and 1 sent to the trap");
    expect(body("Cost of the night")).toContain("costing $");
    expect(body("Cost of the night")).toContain("not counted");
  });

  it("writes the calm versions when there is nothing to say", async () => {
    const { db } = testDb();
    const s = buildNightSummary(readNightRecords(db, window()), undefined, NOW);
    const text = templateText(s);
    const body = (title: string) => text.sections.find((x) => x.title === title)?.body ?? "";
    expect(body("What went wrong")).toContain("Nothing I can find.");
    expect(body("Needs you")).toBe("Nothing. Enjoy your coffee.");
    expect(body("Crash and resume")).toBe("No crashes or restarts.");
    expect(body("Server cost saved")).toContain("nothing saved");
    // No files yet: nothing to deliver again.
    expect(
      await redeliverReport({ db, nightId: FIXTURE_NIGHT, runsDir: tempDir(), channels: [] }),
    ).toBeUndefined();
    expect(headlineOf("# no headline here")).toBe("");
  });
});

describe("cost fallbacks", () => {
  const visitor = (overrides: Partial<VisitorTraffic>): VisitorTraffic => ({
    subject: "v",
    requests: 0,
    limited: 0,
    durationMs: 0,
    resBytes: 0,
    reqBytes: 0,
    pathCounts: {},
    windows: [],
    ...overrides,
  });

  it("falls back from the path average to the visitor's own, then the site's", () => {
    const busy = visitor({
      subject: "a",
      requests: 10,
      limited: 5,
      durationMs: 1000,
      resBytes: 10_000,
      pathCounts: { "/a": 5, "/b": 5 },
      // Two paths in one window: no exact per-path average.
      windows: [
        { requests: 10, durationMs: 1000, bytes: 10_000, pathCounts: { "/a": 5, "/b": 5 } },
      ],
    });
    expect(estimateCostSaved([busy])).toMatchObject({ blocked_requests: 5, compute_seconds: 0.5 });
    const trapped = visitor({ subject: "t", requests: 4, limited: 2, durationMs: 40_000 });
    const plain = visitor({ subject: "p", requests: 2, durationMs: 200, resBytes: 2_000 });
    const saved = estimateCostSaved([trapped, plain], [{ path: "/nowhere?x=1" }], new Set(["t"]));
    // The trapped visitor's tarpit time is left out: the site average (100 ms) is used instead.
    expect(saved).toMatchObject({ blocked_requests: 2, trapped_requests: 1, compute_seconds: 0.3 });
    expect(estimateCostSaved([visitor({ limited: 3 })])).toMatchObject({ compute_seconds: 0 });
  });
});

describe("the truth file", () => {
  it("is optional, and damaged lines are counted, not trusted", () => {
    expect(readTruth(undefined)).toBeUndefined();
    const dir = tempDir("nw-truth-");
    expect(readTruth(dir)).toBeUndefined();
    writeFileSync(join(dir, TRUTH_FILE), 'not json\n{"event":"started"}\n\n');
    expect(readTruth(dir)).toEqual({ waves: [], badLines: 2 });
    expect(parseTruth("").waves).toEqual([]);
  });
});
