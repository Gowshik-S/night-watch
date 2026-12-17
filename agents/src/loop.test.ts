import { afterEach, describe, expect, it, vi } from "vitest";
import { listEvents } from "./db/events.js";
import { requireIncident } from "./db/incidents.js";
import { NightWatch, jsonLogger, silentLogger, type Logger } from "./loop.js";
import { Responder } from "./responder/responder.js";
import { Sentinel } from "./sentinel/sentinel.js";
import {
  appendLog,
  cleanTempDirs,
  fixtureLines,
  seedIncident,
  tempDir,
  testDb,
  testThresholds,
} from "./testing/support.js";
import type { IncidentRunResult } from "./workflow/runner.js";

afterEach(() => {
  cleanTempDirs();
  vi.restoreAllMocks();
});

function setup(runIncident: (id: number) => Promise<IncidentRunResult>, concurrency = 2) {
  const { db } = testDb();
  const logDir = tempDir("nw-loop-logs-");
  const t = testThresholds();
  const logs: string[] = [];
  const logger: Logger = { info: (m) => logs.push(m), error: (m) => logs.push(`error: ${m}`) };
  const nightWatch = new NightWatch({
    db,
    sentinel: new Sentinel(db, { logDir, thresholds: t.sentinel }),
    responder: new Responder(db, { client: undefined, maxTargets: 1 }),
    runIncident,
    concurrency,
    reanalyseAfterMs: 0,
    logger,
  });
  return { db, logDir, nightWatch, logs };
}

const ok = (id: number): Promise<IncidentRunResult> =>
  Promise.resolve({ incidentId: id, workflowRunId: "run", status: "succeeded", output: null });

describe("NightWatch main loop", () => {
  it("starts one workflow per pending incident, at most `concurrency` at a time", async () => {
    const started: number[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { db, nightWatch } = setup(async (id) => {
      started.push(id);
      await gate;
      return ok(id);
    });
    const ids = [seedIncident(db), seedIncident(db), seedIncident(db)];
    expect(nightWatch.tick().started).toEqual(ids.slice(0, 2));
    // Already running or over the limit: nothing new starts.
    expect(nightWatch.tick().started).toEqual([]);
    release();
    await nightWatch.idle();
    expect(started).toEqual(ids.slice(0, 2));
    db.close();
  });

  it("feeds incidents from Sentinel to the workflow", async () => {
    const seen: number[] = [];
    const { db, logDir, nightWatch, logs } = setup((id) => {
      seen.push(id);
      return ok(id);
    });
    appendLog(logDir, fixtureLines("bot-flood"));
    const tick = nightWatch.tick();
    expect(tick.poll.opened).toHaveLength(1);
    await nightWatch.idle();
    expect(seen).toEqual(tick.poll.opened);
    expect(logs).toContain("incident workflow finished");
    db.close();
  });

  it("escalates an incident whose workflow keeps failing", async () => {
    const { db, nightWatch, logs } = setup((id) =>
      id % 2 === 0
        ? Promise.reject(new Error("boom"))
        : Promise.resolve({
            incidentId: id,
            workflowRunId: "r",
            status: "failed",
            output: { error: "x" },
          }),
    );
    const first = seedIncident(db);
    const second = seedIncident(db);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      nightWatch.tick();
      await nightWatch.idle();
    }
    expect(requireIncident(db, first).status).toBe("escalated");
    expect(requireIncident(db, second).status).toBe("escalated");
    expect(listEvents(db, { type: "workflow_failed" })).toHaveLength(6);
    expect(logs.filter((l) => l === "error: incident workflow failed")).toHaveLength(6);
    db.close();
  });

  it("runs until aborted, surviving a failing tick", async () => {
    const { db, nightWatch, logs } = setup(ok);
    const controller = new AbortController();
    let ticks = 0;
    vi.spyOn(nightWatch, "tick").mockImplementation(() => {
      ticks += 1;
      if (ticks === 1) throw new Error("disk hiccup");
      controller.abort();
      return {
        poll: {
          lines: 0,
          badLines: 0,
          duplicateLines: 0,
          opened: [],
          merged: [],
          closed: [],
          lostTrack: false,
        },
        expired: [],
        started: [],
      };
    });
    await nightWatch.run(1, controller.signal);
    expect(ticks).toBe(2);
    expect(logs).toContain("error: tick failed");
    db.close();
  });

  it("logs JSON lines", () => {
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    jsonLogger.info("hello", { n: 1 });
    jsonLogger.error("oops");
    silentLogger.info("ignored");
    expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toMatchObject({
      level: "info",
      message: "hello",
      n: 1,
    });
    expect(JSON.parse(String(err.mock.calls[0]?.[0]))).toMatchObject({
      level: "error",
      message: "oops",
    });
  });
});
