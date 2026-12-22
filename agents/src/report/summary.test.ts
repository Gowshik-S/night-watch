import { afterEach, describe, expect, it } from "vitest";
import { recordStartup, recordStop } from "../lifecycle.js";
import { silentLogger } from "../log.js";
import {
  buildFixtureNight,
  FIXTURE_NIGHT,
  FIXTURE_RULES,
  fixtureTruth,
  MIN,
  owner,
  pollTrapLog,
  seedRealDecoyKeys,
  seedRealFixes,
  T0,
  trapLine,
} from "../testing/report-fixture.js";
import { cleanTempDirs, seedIncident, testDb } from "../testing/support.js";
import { listFixes, updateFix } from "../fixer/store.js";
import { nightWindow } from "./night.js";
import { readNightRecords } from "./records.js";
import { buildNightSummary } from "./summary.js";
import { parseTruth } from "./truth.js";

afterEach(cleanTempDirs);

const NOW = T0 + 6 * 60 * MIN;

function fixture() {
  const { db } = testDb();
  buildFixtureNight(db);
  return { db, records: readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)) };
}

describe("buildNightSummary from a fixture database", () => {
  it("counts verdicts and actions and builds a timeline", () => {
    const { records } = fixture();
    const s = buildNightSummary(records, undefined, NOW);
    expect(s.night_id).toBe(FIXTURE_NIGHT);
    expect(s.totals.incidents).toBe(6);
    expect(s.totals.by_verdict).toEqual({ attack: 4, real_rush: 1, unclear: 1, undecided: 0 });
    expect(s.totals.by_action).toMatchObject({ slow_down: 2, trap: 1, watch: 2, request_fix: 1 });
    expect(s.totals.limits_applied).toBe(5);
    expect(s.totals.actions_failed).toBe(1);
    expect(s.headline_facts).toMatchObject({ attacks_stopped: 3, rushes_let_through: 1 });
    expect(s.timeline.map((e) => e.time)).toEqual([
      "02:00",
      "02:20",
      "02:40",
      "03:00",
      "03:20",
      "03:30",
    ]);
    expect(s.timeline[0]?.result).toBe("1 visitor(s) slowed down for up to 600 s");
    expect(s.timeline[5]?.result).toMatch(/^limit failed/);
    expect(s.timeline[1]?.subject).toBe("203.0.113.x");
  });

  it("sanitises attacker text into short previews", () => {
    const s = buildNightSummary(fixture().records, undefined, NOW);
    expect(s.timeline[2]?.top_path).toBe("/.env??script??");
    expect(JSON.stringify(s)).not.toMatch(/<script>|198\.51\.100\.23\b/);
  });

  it("lists the mistakes the agents can see without truth data", () => {
    const s = buildNightSummary(fixture().records, undefined, NOW);
    expect(s.mistakes.basis).toBe("self");
    expect(s.mistakes.items.map((m) => m.kind)).toEqual([
      "unclear",
      "action_failed",
      "model_fallback",
    ]);
    expect(s.mistakes.items[2]?.text).toContain("per-hour model call cap of 200 reached");
  });

  it("estimates the cost saved and labels it", () => {
    const s = buildNightSummary(fixture().records, undefined, NOW);
    expect(s.cost_saved).toMatchObject({
      estimate: true,
      blocked_requests: 400,
      trapped_requests: 0,
      compute_seconds: 2,
      megabytes: 0.4,
    });
  });

  it("reports needs-you items, restarts and costs", () => {
    const s = buildNightSummary(fixture().records, undefined, NOW);
    expect(s.needs_you.map((n) => [n.kind, n.incident_id])).toEqual([["unclear", 5]]);
    expect(s.crash_resume.map((c) => c.text)).toEqual([
      "Night Watch stopped without a clean shutdown around 02:21 UTC; started again at 02:30 UTC.",
      "Incident #2 was at step 3 of 4 (respond).",
      "Picked up incident #2 again from step 3 of 4 (respond).",
      "The demo shop restarted; I put 0 limit(s) back.",
    ]);
    expect(s.costs).toMatchObject({
      model_calls: 2,
      rule_based_answers: 1,
      tirion_runs: 0,
      tirion_cost_usd: null,
    });
  });

  it("leaves out incidents from other nights", () => {
    const { db } = testDb();
    seedIncident(db, { seenMs: T0 - 2 * 24 * 60 * MIN });
    buildFixtureNight(db);
    const s = buildNightSummary(
      readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)),
      undefined,
      NOW,
    );
    expect(s.totals.incidents).toBe(6);
  });

  it("reads the fixes, decoy keys and trap requests phases 5 and 6 store", () => {
    const { db } = testDb();
    buildFixtureNight(db);
    seedRealFixes(db);
    seedRealDecoyKeys(db);
    pollTrapLog(db, [
      trapLine(T0 + 41 * MIN, "/admin/login"),
      trapLine(T0 + 42 * MIN, "/admin/login?next=/"),
      trapLine(T0 + 43 * MIN, "/etc/passwd 192.0.2.1"),
      trapLine(T0 - 2 * 24 * 60 * MIN, "/from-another-night"),
    ]);
    const s = buildNightSummary(
      readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)),
      undefined,
      NOW,
    );
    expect(s.needs_you.map((n) => n.kind)).toEqual([
      "pull_request",
      "fix_failed",
      "unclear",
      "key_change",
    ]);
    expect(s.needs_you[0]?.link).toBe("https://github.com/example/night-watch/pull/7");
    expect(s.needs_you[3]?.text).toContain("never reached the demo shop: connection refused");
    expect(s.fixes).toEqual([
      {
        incident_id: 4,
        status: "pr_open",
        pull_request: "https://github.com/example/night-watch/pull/7",
      },
      { incident_id: 6, status: "rejected", pull_request: null },
    ]);
    expect(s.costs).toMatchObject({ tirion_runs: 3, tirion_cost_usd: 1.75 });
    expect(s.decoy_keys).toEqual({ total: 2, retired: 1, active: 1 });
    expect(s.trap).toMatchObject({ trapped_visitors: 1, trap_events: 1, logged_tries: 3 });
    expect(s.trap.previews).toEqual([
      "/admin/login",
      "/admin/login?next?/",
      "/etc/passwd?192.0.2.x",
    ]);
    expect(s.cost_saved.trapped_requests).toBe(3);
    expect(s.mistakes.items.find((m) => m.kind === "fix_failed")?.text).toBe(
      "Tirion's fix for incident #6 didn't make it (rejected): blocks real students.",
    );
  });

  it("says when CI failed before the SonarQube scan, not that the quality gate failed", () => {
    const { db } = testDb();
    buildFixtureNight(db);
    seedRealFixes(db);
    const prFix = listFixes(db).find((f) => f.incidentId === 4);
    updateFix(
      db,
      prFix?.id ?? 0,
      { status: "failed", failure: "CI checks failed before the SonarQube scan: npm test" },
      T0 + 80 * MIN,
    );
    const s = buildNightSummary(
      readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)),
      undefined,
      NOW,
    );
    expect(s.needs_you.find((n) => n.incident_id === 4)).toEqual({
      kind: "fix_failed",
      incident_id: 4,
      text: "CI checks failed before the SonarQube scan (npm test) on the pull request for incident #4, so the quality gate never ran; the weak spot is still open.",
      link: "https://github.com/example/night-watch/pull/7",
    });
    expect(s.needs_you.find((n) => n.incident_id === 6)?.text).toBe(
      "Tirion couldn't finish the fix for incident #6; the weak spot is still open.",
    );
    const mistakes = s.mistakes.items.filter((m) => m.kind === "fix_failed").map((m) => m.text);
    expect(mistakes).toContain(
      "Tirion's fix for incident #4 didn't make it (failed): CI checks failed before the SonarQube scan: npm test.",
    );
    expect(JSON.stringify(s)).not.toMatch(/quality gate failed/);
  });

  it("tells a clean restart from a crash with no incident in flight", () => {
    const { db } = testDb();
    buildFixtureNight(db);
    recordStop(db, owner(102), silentLogger, T0 + 100 * MIN);
    recordStartup(db, owner(103), silentLogger, T0 + 101 * MIN);
    recordStartup(db, owner(104), silentLogger, T0 + 110 * MIN);
    const s = buildNightSummary(
      readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)),
      undefined,
      NOW,
    );
    expect(s.crash_resume.map((c) => c.text).slice(4)).toEqual([
      "Night Watch stopped cleanly around 03:40 UTC; started again at 03:41 UTC.",
      "Night Watch stopped without a clean shutdown around 03:41 UTC; started again at 03:50 UTC.",
    ]);
  });
});

describe("mistakes against the traffic truth file", () => {
  it("finds false positives, false negatives and missed waves", () => {
    const s = buildNightSummary(fixture().records, parseTruth(fixtureTruth()), NOW);
    expect(s.mistakes.basis).toBe("truth");
    const items = s.mistakes.items;
    expect(items.find((m) => m.kind === "false_positive")).toMatchObject({
      incident_id: 2,
      visitors: 3,
      seconds: 40,
    });
    expect(items.filter((m) => m.kind === "false_negative").map((m) => m.incident_id)).toEqual([
      5, 6,
    ]);
    expect(items.find((m) => m.incident_id === 6 && m.kind === "false_negative")?.text).toContain(
      "the limit never took effect",
    );
    expect(items.filter((m) => m.kind === "missed_wave")).toHaveLength(1);
    expect(items.some((m) => m.kind === "false_positive" && m.incident_id === 1)).toBe(false);
    // The agents' own mistakes are never dropped when truth data exists.
    expect(items.map((m) => m.kind)).toEqual(
      expect.arrayContaining(["unclear", "action_failed", "model_fallback", "truth_unreadable"]),
    );
    expect(s.truth).toEqual({ available: true, waves: 7 });
  });

  it("flags an attack verdict on a real rush even when nobody was slowed", () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const relabelled = parseTruth(
      fixtureTruth()
        .split("\n")
        .map((line) =>
          line.includes("w-bot2")
            ? line.replace('"attack"', '"real_rush"').replace("bot-flood", "student-rush")
            : line,
        )
        .join("\n"),
    );
    const s = buildNightSummary(
      readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)),
      relabelled,
      NOW,
    );
    expect(
      s.mistakes.items.find((m) => m.incident_id === 6 && m.kind === "wrong_verdict")?.text,
    ).toContain("nobody was slowed down");
    expect(s.mistakes.items.some((m) => m.incident_id === 6 && m.kind === "false_negative")).toBe(
      false,
    );
  });
});
