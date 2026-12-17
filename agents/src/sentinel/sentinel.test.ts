import { renameSync } from "node:fs";
import { join } from "node:path";
import type { TrafficPattern } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { loadCursor } from "../db/cursor.js";
import { listEvents } from "../db/events.js";
import { listIncidents, setIncidentStatus } from "../db/incidents.js";
import { countWindows } from "../db/windows.js";
import {
  appendLog,
  cleanTempDirs,
  fixtureLines,
  logLine,
  tempDir,
  testDb,
  testThresholds,
} from "../testing/support.js";
import { Sentinel } from "./sentinel.js";
import { LIVE_LOG } from "./tail.js";

afterEach(cleanTempDirs);

function setup(overrides: Parameters<typeof testThresholds>[0] = {}) {
  const { db } = testDb();
  const logDir = tempDir("nw-logs-");
  const thresholds = testThresholds(overrides).sentinel;
  return {
    db,
    logDir,
    sentinel: new Sentinel(db, { logDir, thresholds, now: () => 1_000 }),
    thresholds,
  };
}

describe("Sentinel signals from recorded traffic", () => {
  const cases: [TrafficPattern, number][] = [
    ["student-rush", 1],
    ["bot-flood", 1],
    ["scanner", 1],
    ["password-guessing", 1],
    ["quiet", 0],
  ];

  it.each(cases)("%s raises %i incident(s)", (pattern, count) => {
    const { db, logDir, sentinel } = setup();
    appendLog(logDir, fixtureLines(pattern));
    const result = sentinel.poll();
    expect(result.badLines).toBe(0);
    expect(result.opened).toHaveLength(count);
    expect(listIncidents(db)).toHaveLength(count);
    db.close();
  });

  it("sees a student rush as many browsing visitors behind one address", () => {
    const { db, logDir, sentinel } = setup();
    appendLog(logDir, fixtureLines("student-rush"));
    sentinel.poll();
    const [rush] = listIncidents(db);
    expect(rush).toMatchObject({
      subjectKind: "address",
      triggers: ["many_visitors"],
      status: "open",
    });
    expect(rush?.signals.visitors).toBe(12);
    expect(rush?.signals.browse_share).toBeGreaterThanOrEqual(0.8);
    expect(rush?.signals.user_agent).toBe("browser");
    expect(rush?.signals.journey_stages).toBe(4);
    expect(rush?.visitorIds).toHaveLength(12);
    expect(rush?.evidence).toMatch(/^One shared address with 12 visitors/);
    db.close();
  });

  it("sees a bot flood as one script hammering one path", () => {
    const { db, logDir, sentinel } = setup();
    appendLog(logDir, fixtureLines("bot-flood"));
    sentinel.poll();
    const [flood] = listIncidents(db);
    expect(flood).toMatchObject({ subjectKind: "visitor", triggers: ["high_rate"] });
    expect(flood?.signals).toMatchObject({
      requests: 150,
      rps: 5,
      journey_stages: 1,
      top_path: "/shops",
      top_path_share: 1,
      user_agent: "script",
      browse_share: 0,
    });
    db.close();
  });

  it("sees a scanner by its decoy hits and errors", () => {
    const { db, logDir, sentinel } = setup();
    appendLog(logDir, fixtureLines("scanner"));
    sentinel.poll();
    const [scan] = listIncidents(db);
    expect(scan?.triggers).toEqual(["decoy_hits", "many_errors"]);
    expect(scan?.signals.decoy_hits).toBe(10);
    expect(scan?.signals.error_ratio).toBe(1);
    db.close();
  });

  it("sees password guessing by its failed logins", () => {
    const { db, logDir, sentinel } = setup();
    appendLog(logDir, fixtureLines("password-guessing"));
    sentinel.poll();
    const [guess] = listIncidents(db);
    expect(guess?.triggers).toEqual(["failed_logins", "many_errors"]);
    expect(guess?.signals.failed_logins).toBeGreaterThanOrEqual(30);
    expect(guess?.signals.failed_logins).toBe(guess?.signals.login_attempts);
    db.close();
  });

  it("does not count requests a limit already refused towards the rate", () => {
    const { db, logDir, sentinel } = setup();
    appendLog(
      logDir,
      fixtureLines("bot-flood").map((line) => ({
        ...line,
        status: 429,
        outcome: "limited" as const,
      })),
    );
    expect(sentinel.poll().opened).toEqual([]);
    db.close();
  });
});

describe("Sentinel crash safety and bookkeeping", () => {
  it("commits the reading position and the incident in one transaction", () => {
    const { db, logDir, thresholds } = setup();
    appendLog(logDir, fixtureLines("bot-flood"));
    const crashing = new Sentinel(db, {
      logDir,
      thresholds,
      beforeCursorSave: () => {
        throw new Error("power cut");
      },
    });
    expect(() => crashing.poll()).toThrow("power cut");
    expect(listIncidents(db)).toEqual([]);
    expect(countWindows(db)).toBe(0);
    expect(loadCursor(db, LIVE_LOG)).toBeUndefined();
    expect(listEvents(db)).toEqual([]);

    // After the restart, the same lines are read once: one incident, every request counted once.
    const restarted = new Sentinel(db, { logDir, thresholds });
    expect(restarted.poll().opened).toHaveLength(1);
    expect(listIncidents(db)[0]?.signals.requests).toBe(150);
    expect(restarted.poll()).toMatchObject({ lines: 0, opened: [], merged: [] });
    expect(listIncidents(db)[0]?.signals.requests).toBe(150);
    db.close();
  });

  it("keeps one open incident per subject and merges new evidence into it", () => {
    const { db, logDir, sentinel } = setup();
    const lines = fixtureLines("bot-flood");
    appendLog(logDir, lines.slice(0, 100));
    const first = sentinel.poll();
    appendLog(logDir, lines.slice(100));
    const second = sentinel.poll();
    expect(second.opened).toEqual([]);
    expect(second.merged).toEqual(first.opened);
    const [incident] = listIncidents(db);
    expect(incident).toMatchObject({ revision: 2, status: "open" });
    expect(incident?.signals.requests).toBe(150);
    expect(() =>
      db
        .prepare(
          `INSERT INTO incidents (subject_kind, subject, address, status, revision, triggers, signals, visitor_ids,
           evidence, first_seen_ms, last_seen_ms, opened_at, updated_at)
         SELECT subject_kind, subject, address, 'open', 1, triggers, signals, visitor_ids, evidence, 0, 0, 'n', 'n'
         FROM incidents`,
        )
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
    db.close();
  });

  it("follows log rotation without losing or repeating lines", () => {
    const { db, logDir, sentinel } = setup();
    const lines = fixtureLines("bot-flood");
    appendLog(logDir, lines.slice(0, 60));
    sentinel.poll();
    appendLog(logDir, lines.slice(60, 90));
    renameSync(join(logDir, LIVE_LOG), join(logDir, `${LIVE_LOG}.1`));
    appendLog(logDir, lines.slice(90));
    expect(sentinel.poll().lines).toBe(90);
    expect(listIncidents(db)[0]?.signals.requests).toBe(150);
    db.close();
  });

  it("opens a new incident once the old one is closed", () => {
    const { db, logDir, sentinel } = setup();
    appendLog(logDir, fixtureLines("bot-flood"));
    const [first] = sentinel.poll().opened;
    setIncidentStatus(db, first ?? 0, "closed", "test", 2_000);
    appendLog(
      logDir,
      fixtureLines("bot-flood").map((l) => ({
        ...l,
        ts: new Date(Date.parse(l.ts) + 1).toISOString(),
      })),
    );
    const second = sentinel.poll();
    expect(second.opened).toHaveLength(1);
    expect(second.opened[0]).not.toBe(first);
    db.close();
  });

  it("closes incidents that saw no new evidence for a while", () => {
    const { db, logDir, sentinel } = setup({ sentinel: { closeAfterMs: 1_000 } });
    appendLog(logDir, fixtureLines("bot-flood"));
    sentinel.poll();
    appendLog(logDir, [logLine({ ts: "2026-12-18T09:00:00.000Z" })]);
    const later = sentinel.poll();
    expect(later.closed).toHaveLength(1);
    expect(listIncidents(db)[0]?.status).toBe("closed");
    expect(listEvents(db, { type: "incident_closed" })).toHaveLength(1);
    db.close();
  });

  it("counts lines it cannot parse and carries on", () => {
    const { db, logDir, sentinel } = setup();
    appendLog(logDir, ["not json", JSON.stringify({ ts: "nope" }), logLine()]);
    expect(sentinel.poll()).toMatchObject({ lines: 1, badLines: 2 });
    db.close();
  });

  it("does nothing when there is no log or nothing new", () => {
    const { db, logDir, sentinel } = setup();
    expect(sentinel.poll()).toMatchObject({ lines: 0, opened: [] });
    appendLog(logDir, [logLine()]);
    sentinel.poll();
    expect(sentinel.poll()).toMatchObject({ lines: 0, opened: [] });
    db.close();
  });
});
