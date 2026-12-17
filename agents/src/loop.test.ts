import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listActions } from "./db/actions.js";
import type { Db } from "./db/database.js";
import { listDecisions } from "./db/decisions.js";
import { listEvents } from "./db/events.js";
import { requireIncident, setIncidentStatus } from "./db/incidents.js";
import {
  NightWatch,
  jsonLogger,
  pause,
  silentLogger,
  type Logger,
  type TickResult,
} from "./loop.js";
import { Advisors } from "./models/advisors.js";
import { ModelBudget } from "./models/budget.js";
import { Responder } from "./responder/responder.js";
import { Sentinel } from "./sentinel/sentinel.js";
import {
  MemoryShop,
  appendLog,
  cleanTempDirs,
  fixtureLines,
  seedIncident,
  tempDir,
  testDb,
  testThresholds,
} from "./testing/support.js";
import { createIncidentRunner, type IncidentRunResult } from "./workflow/runner.js";
import { analyseStep, decideStep, type StepDeps } from "./workflow/steps.js";

afterEach(() => {
  cleanTempDirs();
  vi.restoreAllMocks();
});

function setup(
  runIncident: (id: number) => Promise<IncidentRunResult>,
  concurrency = 2,
  logger?: Logger,
  maxAttempts = 3,
) {
  const { db } = testDb();
  const logDir = tempDir("nw-loop-logs-");
  const t = testThresholds();
  const logs: string[] = [];
  const nightWatch = new NightWatch({
    db,
    sentinel: new Sentinel(db, { logDir, thresholds: t.sentinel }),
    responder: new Responder(db, { client: undefined }),
    runIncident,
    concurrency,
    reanalyseAfterMs: 0,
    maxAttempts,
    logger: logger ?? { info: (m) => logs.push(m), error: (m) => logs.push(`error: ${m}`) },
  });
  return { db, logDir, nightWatch, logs };
}

/** The real workflow with rule-based agents, a shop and a main loop on one database. */
function withWorkflow(shop: MemoryShop, db: Db = testDb().db) {
  const t = testThresholds();
  const responder = new Responder(db, { client: shop });
  const advisors = new Advisors({
    provider: undefined,
    budget: new ModelBudget(db, { perIncident: 0, perHour: 0 }),
    policy: t.policy,
  });
  const deps: StepDeps = { db, advisors, responder, policy: t.policy, now: Date.now };
  const incidents = createIncidentRunner({ deps });
  const nightWatch = new NightWatch({
    db,
    sentinel: new Sentinel(db, { logDir: tempDir("nw-loop-logs-"), thresholds: t.sentinel }),
    responder,
    runIncident: (id) => incidents.run(id),
    concurrency: 2,
    reanalyseAfterMs: 0,
  });
  return { db, deps, responder, nightWatch };
}

const quietTick: TickResult = {
  poll: {
    lines: 0,
    badLines: 0,
    duplicateLines: 0,
    opened: [],
    merged: [],
    closed: [],
    lostTrack: false,
    pruned: 0,
  },
  expired: [],
  resumedWorkflows: [],
  resumed: [],
  started: [],
};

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
      return quietTick;
    });
    await nightWatch.run(1, controller.signal);
    expect(ticks).toBe(2);
    expect(logs).toContain("error: tick failed");
    db.close();
  });

  it("leaves no abort listener behind between polls", async () => {
    const { db, nightWatch } = setup(ok);
    const controller = new AbortController();
    const listeners: number[] = [];
    vi.spyOn(nightWatch, "tick").mockImplementation(() => {
      listeners.push(getEventListeners(controller.signal, "abort").length);
      if (listeners.length === 5) controller.abort();
      return quietTick;
    });
    await nightWatch.run(1, controller.signal);
    expect(listeners).toEqual([0, 0, 0, 0, 0]);
    db.close();
  });

  it("pauses until the time is up or the signal aborts", async () => {
    const controller = new AbortController();
    await pause(1, controller.signal);
    const waiting = pause(60_000, controller.signal);
    controller.abort();
    await expect(waiting).resolves.toBeUndefined();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("never lets a failing job become an unhandled rejection", async () => {
    const logs: string[] = [];
    const logger: Logger = {
      info: () => undefined,
      error: (m) => {
        if (m === "incident workflow failed") throw new Error("log disk full");
        logs.push(m);
      },
    };
    const { db, nightWatch } = setup(() => Promise.reject(new Error("boom")), 2, logger);
    seedIncident(db);
    nightWatch.tick();
    await nightWatch.idle();
    expect(logs).toEqual(["incident job failed"]);
    db.close();
  });

  it("never reopens an incident that was closed while its workflow failed", async () => {
    const holder: { db?: Db } = {};
    const run = (id: number): Promise<IncidentRunResult> => {
      if (holder.db !== undefined) setIncidentStatus(holder.db, id, "closed", "quiet", 1);
      return Promise.reject(new Error("boom"));
    };
    const made = setup(run, 2, undefined, 1);
    holder.db = made.db;
    const id = seedIncident(made.db);
    made.nightWatch.tick();
    await made.nightWatch.idle();
    expect(listEvents(made.db, { type: "workflow_failed" })).toHaveLength(1);
    expect(requireIncident(made.db, id).status).toBe("closed");
    expect(listEvents(made.db, { type: "incident_status" })).toHaveLength(0);
    made.db.close();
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

describe("NightWatch never loses a decision", () => {
  it("carries out a decision recorded just before a crash, exactly once", async () => {
    const shop = new MemoryShop();
    const before = withWorkflow(shop);
    const id = seedIncident(before.db);
    // The process dies right after the decide step committed.
    await decideStep(before.deps, await analyseStep(before.deps, id));
    expect(shop.puts).toHaveLength(0);

    const after = withWorkflow(shop, before.db);
    await after.nightWatch.start();
    const tick = after.nightWatch.tick();
    expect(tick).toMatchObject({ resumed: [id], started: [] });
    await after.nightWatch.idle();
    expect(shop.limits.size).toBe(1);
    expect(listActions(after.db).map((a) => a.status)).toEqual(["done"]);
    expect(requireIncident(after.db, id).status).toBe("acted");
    expect(listEvents(after.db, { type: "decision_resumed" })).toHaveLength(1);

    expect(after.nightWatch.tick()).toMatchObject({ resumed: [], started: [] });
    await after.nightWatch.idle();
    expect(shop.puts).toHaveLength(1);
    expect(listDecisions(after.db)).toHaveLength(1);
    after.db.close();
  });

  it("carries out a decision whose respond step threw, exactly once", async () => {
    const shop = new MemoryShop();
    const { db, responder, nightWatch } = withWorkflow(shop);
    const id = seedIncident(db);
    vi.spyOn(responder, "respond").mockRejectedValueOnce(new Error("respond crashed"));
    expect(nightWatch.tick().started).toEqual([id]);
    await nightWatch.idle();
    expect(listEvents(db, { type: "workflow_failed" })).toHaveLength(1);
    expect(shop.puts).toHaveLength(0);

    // No new workflow (it would make a new decision): the recorded one is carried out.
    expect(nightWatch.tick()).toMatchObject({ resumed: [id], started: [] });
    await nightWatch.idle();
    nightWatch.tick();
    await nightWatch.idle();
    expect(shop.limits.size).toBe(1);
    expect(shop.puts).toHaveLength(1);
    expect(listDecisions(db)).toHaveLength(1);
    expect(listActions(db).map((a) => a.status)).toEqual(["done"]);
    expect(requireIncident(db, id).status).toBe("acted");
    db.close();
  });

  it("applies the limit once the shop is back after being briefly down", async () => {
    const shop = new MemoryShop();
    shop.down = true;
    const { db, nightWatch } = withWorkflow(shop);
    const id = seedIncident(db);
    nightWatch.tick();
    await nightWatch.idle();
    expect(listActions(db).map((a) => a.status)).toEqual(["starting"]);
    expect(requireIncident(db, id).status).toBe("open");

    await nightWatch.maintain();
    expect(listActions(db).map((a) => a.status)).toEqual(["starting"]);

    shop.down = false;
    await nightWatch.maintain();
    nightWatch.tick();
    await nightWatch.idle();
    expect(listActions(db).map((a) => a.status)).toEqual(["done"]);
    expect(shop.limits.size).toBe(1);
    expect(requireIncident(db, id).status).toBe("acted");
    expect(listDecisions(db)).toHaveLength(1);
    db.close();
  });
});
