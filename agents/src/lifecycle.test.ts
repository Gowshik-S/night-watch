import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { beginWorkflowRun, saveCheckpoint } from "./db/checkpoints.js";
import { listEvents } from "./db/events.js";
import { FIX_WORKFLOW } from "./db/workflow-kinds.js";
import {
  crashPointHook,
  formatLogLine,
  nightId,
  nightLogger,
  nightLogPath,
  recordStartup,
  recordStop,
} from "./lifecycle.js";
import { silentLogger } from "./log.js";
import { readLog } from "./testing/child.js";
import { cleanTempDirs, seedIncident, tempDir, testDb } from "./testing/support.js";

afterEach(cleanTempDirs);

const owner = (pid: number) => ({ id: `host:${String(pid)}`, host: "host", pid });

describe("test crash points", () => {
  it("kill only at the configured point, saying so first", () => {
    const kills: string[] = [];
    const errors: string[] = [];
    const logger = { info: () => undefined, error: (m: string) => errors.push(m) };
    const kill = (): void => {
      kills.push("killed");
    };
    expect(crashPointHook(undefined, "responder_after_shop_put", logger, kill)).toBeUndefined();
    expect(
      crashPointHook("sentinel_before_cursor_save", "responder_after_shop_put", logger, kill),
    ).toBeUndefined();
    crashPointHook("responder_after_shop_put", "responder_after_shop_put", logger, kill)?.();
    expect(kills).toEqual(["killed"]);
    expect(errors[0]).toMatch(/test crash point reached: responder_after_shop_put/);
  });
});

describe("run log", () => {
  it("files a night under the evening it started, across midnight", () => {
    expect(nightId(Date.parse("2026-12-18T02:00:00Z"))).toBe("2026-12-17");
    expect(nightId(Date.parse("2026-12-17T21:00:00Z"))).toBe("2026-12-17");
    expect(nightLogPath("runs", "n1")).toBe(join("runs", "n1", "night-watch.log"));
  });

  it("uses the same local nights as the morning report", () => {
    const kolkata = { timeZone: "Asia/Kolkata", cutoff: "12:00" };
    // 17:00 and 18:30 IST: one evening, one log folder.
    expect(nightId(Date.parse("2026-12-17T11:30:00Z"), kolkata)).toBe("2026-12-17");
    expect(nightId(Date.parse("2026-12-17T13:00:00Z"), kolkata)).toBe("2026-12-17");
    expect(nightId(Date.parse("2026-12-17T11:30:00Z"))).toBe("2026-12-16");
  });

  it("writes timestamped lines to the file and the base logger", () => {
    const path = join(tempDir(), "runs", "n1", "night-watch.log");
    const seen: string[] = [];
    const logger = nightLogger(
      { info: (m) => seen.push(m), error: (m) => seen.push(`!${m}`) },
      path,
      () => Date.parse("2026-12-18T02:00:00Z"),
    );
    logger.info("hello", { a: 1 });
    logger.error("oops");
    expect(readLog(path)).toBe(
      '2026-12-18T02:00:00.000Z INFO  hello {"a":1}\n2026-12-18T02:00:00.000Z ERROR oops\n',
    );
    expect(seen).toEqual(["hello", "!oops"]);
    expect(formatLogLine(new Date(0), "info", "x", {})).toBe("1970-01-01T00:00:00.000Z INFO  x\n");
  });
});

describe("start-up record", () => {
  it("tells a clean stop from a kill, naming the step of each unfinished incident", () => {
    const { db } = testDb();
    const lines: string[] = [];
    const logger = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
    expect(recordStartup(db, owner(1), logger, 1_000).stoppedUncleanly).toBe(false);
    recordStop(db, owner(1), silentLogger, 2_000);
    expect(recordStartup(db, owner(2), logger, 3_000).stoppedUncleanly).toBe(false);
    expect(listEvents(db, { type: "process_stopped_detected" })).toHaveLength(0);

    // Process 2 is killed with no incident in flight: one detection without an incident.
    expect(recordStartup(db, owner(3), logger, 4_000).previousPid).toBe(2);
    expect(listEvents(db, { type: "process_stopped_detected" })[0]?.data).toMatchObject({
      incident_id: null,
    });

    // Process 3 is killed while an incident waits for its decide step.
    const incidentId = seedIncident(db);
    beginWorkflowRun(db, incidentId, 5_000);
    saveCheckpoint(
      db,
      incidentId,
      "run-1",
      {
        id: "cp",
        phase: "after_superstep",
        superstep: 1,
        createdAt: "",
        completedNodeIds: ["input", "analyse"],
        scheduledNodeIds: [],
        matchedEdgeIds: [],
        nextNodeIds: ["decide"],
        state: { input: { incident_id: incidentId } },
      },
      5_000,
    );
    const report = recordStartup(db, owner(4), logger, 6_000);
    expect(report.unfinished).toEqual([
      { incidentId, position: { step: "decide", index: 2, total: 4 } },
    ]);
    expect(listEvents(db, { type: "process_stopped_detected" }).at(-1)?.data).toMatchObject({
      incident_id: incidentId,
      step: "decide",
      step_index: 2,
      total_steps: 4,
    });
    expect(lines).toContain(`incident ${String(incidentId)} was stopped at step 2 of 4 (decide)`);

    // A clean stop with the incident drained: the next start says it will be picked up.
    recordStop(db, owner(4), silentLogger, 7_000);
    recordStartup(db, owner(5), logger, 8_000);
    expect(lines.at(-1)).toBe("1 incident paused at the last shutdown will be picked up again");
    db.close();
  });

  it("names the step of an unfinished fix workflow after a kill", () => {
    const { db } = testDb();
    const lines: string[] = [];
    const logger = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
    const incidentId = seedIncident(db);
    recordStartup(db, owner(1), silentLogger, 1_000);
    beginWorkflowRun(db, incidentId, 2_000, FIX_WORKFLOW);
    saveCheckpoint(
      db,
      incidentId,
      "fix-run-1",
      {
        id: "cp",
        phase: "after_superstep",
        superstep: 2,
        createdAt: "",
        completedNodeIds: ["input", "prepare", "fix"],
        scheduledNodeIds: [],
        matchedEdgeIds: [],
        nextNodeIds: ["judge"],
        state: { input: { fix_id: 1 } },
      },
      2_000,
      FIX_WORKFLOW,
    );
    const report = recordStartup(db, owner(2), logger, 3_000);
    expect(report.unfinished).toEqual([]);
    expect(report.unfinishedFixes).toEqual([
      { incidentId, position: { step: "judge", index: 3, total: 6 } },
    ]);
    expect(listEvents(db, { type: "process_stopped_detected" })[0]?.data).toMatchObject({
      incident_id: incidentId,
      workflow: "fix",
      step: "judge",
      step_index: 3,
      total_steps: 6,
    });
    expect(lines).toContain(
      `fix for incident ${String(incidentId)} was stopped at step 3 of 6 (judge)`,
    );
    db.close();
  });
});
