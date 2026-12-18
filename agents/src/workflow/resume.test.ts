import { join } from "node:path";
import {
  SqliteOmegaDurableTaskJournalStore,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type ModelProvider,
} from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import type { Analysis, LimitRequest, Proposal } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { listActions } from "../db/actions.js";
import {
  beginWorkflowRun,
  getWorkflow,
  saveCheckpoint,
  setWorkflowStatus,
} from "../db/checkpoints.js";
import { openDatabase, type Db } from "../db/database.js";
import { listEvents } from "../db/events.js";
import {
  acquireLease,
  leaseHolder,
  mayTake,
  releaseLease,
  type LeaseOptions,
} from "../db/leases.js";
import { Advisors } from "../models/advisors.js";
import { ModelBudget } from "../models/budget.js";
import type { PutOutcome } from "../responder/limits-client.js";
import { Responder } from "../responder/responder.js";
import {
  MemoryShop,
  cleanTempDirs,
  scriptedAgents,
  seedIncident,
  tempDir,
  testThresholds,
} from "../testing/support.js";
import { INDETERMINATE_JOURNAL_STEP } from "./durable.js";
import {
  createIncidentRunner,
  isIndeterminate,
  stepNumber,
  stepPosition,
  type IncidentRunnerOptions,
} from "./runner.js";

afterEach(cleanTempDirs);

const policy = testThresholds().policy;
const flood: Analysis = {
  verdict: "attack",
  confidence: 0.9,
  attack_type: "flood",
  evidence: "150 requests in 10 s.",
};
const slow: Proposal = { action: "slow_down", duration_seconds: 300, reason: "Slow the script." };
const now = (): number => 1_800_000_000_000;

function leaseFor(id: string, pid: number): LeaseOptions {
  return { owner: { id, host: "test-host", pid }, ttlMs: 60_000, isAlive: () => true };
}

interface ModelOptions {
  readonly provider?: ModelProvider;
  readonly signal?: AbortSignal;
  readonly shutdownGraceMs?: number;
}

/** One "process": its own connection to the shared database file, its own runner. */
function processOn(
  path: string,
  shop: MemoryShop,
  extra: Partial<IncidentRunnerOptions> = {},
  model: ModelOptions = {},
): { db: Db; runner: ReturnType<typeof createIncidentRunner> } {
  const db = openDatabase(path);
  const advisors = new Advisors({
    provider: model.provider ?? scriptedAgents({ analyse: () => flood, propose: () => slow }),
    budget: new ModelBudget(db, { perIncident: 100, perHour: 100 }),
    policy,
    ...(model.signal === undefined ? {} : { signal: model.signal }),
    ...(model.shutdownGraceMs === undefined ? {} : { shutdownGraceMs: model.shutdownGraceMs }),
  });
  const responder = new Responder(db, { client: shop, now });
  const runner = createIncidentRunner({
    deps: { db, advisors, responder, policy, now },
    ...extra,
  });
  return { db, runner };
}

/**
 * A model whose Analyst answers once `answer` resolves (or rejects when the call is aborted), and
 * whose Commander answers at once. `called` is set when the Analyst is asked.
 */
function slowAnalyst(answer: () => Promise<void>): {
  provider: ModelProvider;
  called: () => boolean;
} {
  let called = false;
  const provider = functionModel({
    id: "slow-analyst",
    respond: async (request) => {
      if (request.agent.id === "analyst") {
        called = true;
        await new Promise<void>((resolve, reject) => {
          request.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
          void answer().then(resolve);
        });
        return { content: JSON.stringify(flood) };
      }
      return { content: JSON.stringify(slow) };
    },
  });
  return { provider, called: () => called };
}

const never = (): Promise<void> => new Promise<void>(() => undefined);
const after = (ms: number) => (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** A failed run whose `nodeId` step failed with `error`. */
function failedRun(
  nodeId: string,
  error: string,
): Pick<AgentWorkflowRunOutput, "status" | "steps"> {
  return {
    status: "failed",
    steps: [
      { nodeId: "analyse", status: "succeeded" },
      { nodeId, status: "failed", error },
    ] as unknown as AgentWorkflowRunOutput["steps"],
  };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; !check(); i += 1) {
    if (i > 500) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("workflow positions", () => {
  it("names the next step and its number", () => {
    expect(stepPosition(undefined)).toEqual({ step: "analyse", index: 1, total: 4 });
    expect(stepNumber("respond")).toBe(3);
    expect(stepNumber("input")).toBeUndefined();
  });
});

describe("isIndeterminate", () => {
  const refusal =
    "Durable tool step tool-node:respond is started; its external effect is indeterminate, so Omega will not execute it again.";

  it("matches only Omega's own refusal, on the respond step", () => {
    expect(INDETERMINATE_JOURNAL_STEP.test(refusal)).toBe(true);
    expect(isIndeterminate(failedRun("respond", refusal), ["respond"])).toBe(true);
    expect(isIndeterminate(failedRun("respond", refusal))).toBe(true);
    // The same refusal on a step that is not respond is not settled as respond.
    expect(isIndeterminate(failedRun("decide", refusal), ["respond"])).toBe(false);
  });

  it("ignores the phrase quoted inside other text, and runs that did not fail", () => {
    const quoted = `model said: "${refusal}" and more`;
    expect(isIndeterminate(failedRun("respond", quoted), ["respond"])).toBe(false);
    expect(isIndeterminate(failedRun("respond", "its external effect is indeterminate, so"))).toBe(
      false,
    );
    expect(isIndeterminate({ ...failedRun("respond", refusal), status: "succeeded" })).toBe(false);
    expect(isIndeterminate(undefined)).toBe(false);
  });
});

describe("two processes on one database", () => {
  it("never run the same incident at once, and a drained workflow resumes later", async () => {
    const path = join(tempDir("nw-two-"), "night-watch.db");
    const shop = new MemoryShop();
    const drain = new AbortController();
    const a = processOn(path, shop, {
      lease: leaseFor("process-a", 1001),
      stepPauseMs: 60_000,
      drain: drain.signal,
    });
    const b = processOn(path, shop, { lease: leaseFor("process-b", 1002) });
    const incidentId = seedIncident(a.db);

    const first = a.runner.run(incidentId);
    await until(() => getWorkflow(b.db, incidentId)?.nextStep === "analyse");
    expect(leaseHolder(b.db, incidentId)?.owner).toBe("process-a");
    // Process B sees the lease of a live process A and leaves the incident alone.
    expect((await b.runner.run(incidentId)).status).toBe("busy");
    expect((await b.runner.resume(incidentId)).status).toBe("busy");

    // A drains (SIGTERM): it stops at the next step, the workflow stays unfinished.
    drain.abort();
    expect((await first).status).toBe("waiting");
    expect(a.runner.unfinished()).toEqual([incidentId]);
    expect(leaseHolder(b.db, incidentId)).toBeUndefined();

    // B picks it up from where A stopped, and applies the limit once.
    expect((await b.runner.resume(incidentId)).status).toBe("succeeded");
    expect(getWorkflow(b.db, incidentId)?.status).toBe("finished");
    expect(listActions(b.db)).toHaveLength(1);
    expect(shop.puts).toHaveLength(1);
    a.db.close();
    b.db.close();
  });

  it("takes over a lease only when it expired or its process is gone", () => {
    const mine: LeaseOptions = { ...leaseFor("me", 1), isAlive: (pid) => pid === 2 };
    const held = (pid: number, host = "test-host", expiresAtMs = 2_000) => ({
      owner: `other-${String(pid)}`,
      host,
      pid,
      expiresAtMs,
    });
    expect(mayTake(undefined, mine, 1_000)).toBe(true);
    expect(mayTake(held(2), mine, 1_000)).toBe(false);
    expect(mayTake(held(2), mine, 2_000)).toBe(true);
    expect(mayTake(held(3), mine, 1_000)).toBe(true);
    expect(mayTake(held(3, "elsewhere"), mine, 1_000)).toBe(false);
    expect(mayTake({ ...held(2), owner: "me" }, mine, 1_000)).toBe(true);
  });

  it("takes a lease held under its own pid by another owner at once (a Docker restart)", () => {
    // In a container the restarted process is often pid 1 again; the lease of the dead one is too.
    const mine: LeaseOptions = { ...leaseFor("new-run", 1), isAlive: () => true };
    const deadRun = { owner: "old-run", host: "test-host", pid: 1, expiresAtMs: 30_000 };
    expect(mayTake(deadRun, mine, 1_000)).toBe(true);
    expect(mayTake({ ...deadRun, host: "elsewhere" }, mine, 1_000)).toBe(false);

    const db = openDatabase(join(tempDir("nw-pid1-"), "night-watch.db"));
    const incidentId = seedIncident(db);
    const old: LeaseOptions = { ...leaseFor("old-run", 1), ttlMs: 30_000 };
    expect(acquireLease(db, incidentId, old, 1_000)).toBe(true);
    expect(acquireLease(db, incidentId, mine, 2_000)).toBe(true);
    expect(leaseHolder(db, incidentId)?.owner).toBe("new-run");
    db.close();
  });
});

describe("lease fencing", () => {
  it("refuses the checkpoint of a paused run whose lease was taken over, and stops it", async () => {
    const path = join(tempDir("nw-fence-"), "night-watch.db");
    const shop = new MemoryShop();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const model = slowAnalyst(() => gate);
    const errors: string[] = [];
    const a = processOn(
      path,
      shop,
      {
        lease: leaseFor("process-a", 3001),
        logger: { info: () => undefined, error: (m) => errors.push(m) },
      },
      { provider: model.provider },
    );
    const b = processOn(path, shop, { lease: leaseFor("process-b", 3002) });
    const incidentId = seedIncident(a.db);

    // Process A hangs inside analyse (a long GC pause, a stopped VM) and its lease runs out.
    const first = a.runner.run(incidentId);
    await until(model.called);
    a.db
      .prepare("UPDATE workflow_leases SET expires_at_ms = 0 WHERE incident_id = ?")
      .run(incidentId);

    // Process B takes the incident over and finishes it.
    expect((await b.runner.resume(incidentId)).status).toBe("succeeded");
    const done = getWorkflow(b.db, incidentId);
    expect(done?.status).toBe("finished");

    // A wakes up: its checkpoint write is refused, it stops and writes nothing more.
    release();
    expect((await first).status).toBe("busy");
    expect(getWorkflow(b.db, incidentId)).toEqual(done);
    expect(errors.join("\n")).toMatch(/lost its lease \(its checkpoint write was refused\)/);
    expect(shop.puts).toHaveLength(1);
    expect(listActions(b.db)).toHaveLength(1);
    a.db.close();
    b.db.close();
  });

  it("stops through the drain path as soon as renewing the lease fails", async () => {
    const path = join(tempDir("nw-renew-"), "night-watch.db");
    const shop = new MemoryShop();
    const errors: string[] = [];
    const a = processOn(path, shop, {
      // Renewed every 10 ms; paused for a minute after each checkpoint.
      lease: { ...leaseFor("process-a", 3101), ttlMs: 30 },
      stepPauseMs: 60_000,
      logger: { info: () => undefined, error: (m) => errors.push(m) },
    });
    const incidentId = seedIncident(a.db);
    const first = a.runner.run(incidentId);
    await until(() => getWorkflow(a.db, incidentId)?.nextStep === "analyse");
    a.db
      .prepare("UPDATE workflow_leases SET owner = 'process-b' WHERE incident_id = ?")
      .run(incidentId);

    expect((await first).status).toBe("busy");
    expect(errors.join("\n")).toMatch(/lost its lease \(renewing it failed\)/);
    expect(getWorkflow(a.db, incidentId)).toMatchObject({ status: "running", nextStep: "analyse" });
    expect(shop.puts).toHaveLength(0);
    a.db.close();
  });

  it("writes checkpoints and statuses only for the lease owner", () => {
    const db = openDatabase(join(tempDir("nw-fence-db-"), "night-watch.db"));
    const incidentId = seedIncident(db);
    beginWorkflowRun(db, incidentId, now());
    const checkpoint = {
      id: "c1",
      phase: "after_superstep",
      superstep: 0,
      nextNodeIds: ["analyse"],
      completedNodeIds: ["input"],
      state: {},
    } as unknown as AgentWorkflowCheckpoint;
    expect(acquireLease(db, incidentId, leaseFor("owner", 1), now())).toBe(true);
    expect(saveCheckpoint(db, incidentId, "run", checkpoint, now(), undefined, "intruder")).toBe(
      false,
    );
    expect(
      setWorkflowStatus(db, incidentId, "failed", now(), undefined, undefined, "intruder"),
    ).toBe(false);
    expect(getWorkflow(db, incidentId)).toMatchObject({ status: "running", savedCount: 0 });
    expect(saveCheckpoint(db, incidentId, "run", checkpoint, now(), undefined, "owner")).toBe(true);
    expect(getWorkflow(db, incidentId)).toMatchObject({ nextStep: "analyse", savedCount: 1 });
    db.close();
  });
});

describe("graceful stop", () => {
  it("lets a model call in flight finish, so the drained step ends at its checkpoint", async () => {
    const path = join(tempDir("nw-grace-"), "night-watch.db");
    const drain = new AbortController();
    const model = slowAnalyst(after(100));
    const a = processOn(
      path,
      new MemoryShop(),
      { drain: drain.signal },
      { provider: model.provider, signal: drain.signal, shutdownGraceMs: 10_000 },
    );
    const incidentId = seedIncident(a.db);
    const run = a.runner.run(incidentId);
    await until(model.called);
    drain.abort();
    expect((await run).status).toBe("waiting");
    const row = getWorkflow(a.db, incidentId);
    expect(row).toMatchObject({ status: "running", nextStep: "decide" });
    expect(JSON.stringify(row?.checkpoint?.state)).toContain('"source":"model"');
    a.db.close();
  });

  it("after the grace, stops the call and leaves the step to run again after the restart", async () => {
    const path = join(tempDir("nw-grace-over-"), "night-watch.db");
    const drain = new AbortController();
    const model = slowAnalyst(never);
    const a = processOn(
      path,
      new MemoryShop(),
      { drain: drain.signal },
      { provider: model.provider, signal: drain.signal, shutdownGraceMs: 20 },
    );
    const incidentId = seedIncident(a.db);
    const run = a.runner.run(incidentId);
    await until(model.called);
    drain.abort();
    expect((await run).status).toBe("waiting");
    expect(getWorkflow(a.db, incidentId)).toMatchObject({ status: "running", nextStep: "analyse" });
    a.db.close();
  });

  it("cuts the demo step delay short on a drain", async () => {
    const path = join(tempDir("nw-delay-"), "night-watch.db");
    const drain = new AbortController();
    const a = processOn(path, new MemoryShop(), { drain: drain.signal, stepDelayMs: 60_000 });
    const incidentId = seedIncident(a.db);
    const run = a.runner.run(incidentId);
    await until(() => getWorkflow(a.db, incidentId)?.nextStep === "analyse");
    drain.abort();
    expect((await run).status).toBe("waiting");
    expect(getWorkflow(a.db, incidentId)).toMatchObject({ status: "running", nextStep: "decide" });
    a.db.close();
  });
});

describe("resume after a crash", () => {
  it("refuses a checkpoint from a different workflow graph loudly, then starts over safely", async () => {
    const path = join(tempDir("nw-graph-"), "night-watch.db");
    const shop = new MemoryShop();
    const logs: string[] = [];
    const proc = processOn(path, shop, {
      logger: { info: () => undefined, error: (m) => logs.push(m) },
    });
    const incidentId = seedIncident(proc.db);
    await proc.runner.run(incidentId);
    const saved = getWorkflow(proc.db, incidentId);
    if (saved?.checkpoint === undefined) throw new Error("no checkpoint");
    // As if an older build with other steps saved it.
    const foreign = { ...saved.checkpoint, graphFingerprint: "a-different-graph" };
    saveCheckpoint(proc.db, incidentId, "old-run", foreign, now());
    setWorkflowStatus(proc.db, incidentId, "running", now());

    const result = await proc.runner.resume(incidentId);
    expect(result.status).toBe("succeeded");
    expect(listEvents(proc.db, { type: "workflow_resume_refused" })[0]?.data).toMatchObject({
      reason: "workflow_graph_changed",
    });
    expect(logs.join("\n")).toMatch(/different workflow graph/);
    expect(getWorkflow(proc.db, incidentId)).toMatchObject({ status: "finished", runNo: 2 });
    expect(listActions(proc.db)).toHaveLength(1);
    expect(shop.puts).toHaveLength(1);
    proc.db.close();
  });

  it("settles a respond step cut off mid-call before running it again", async () => {
    const dir = tempDir("nw-indeterminate-");
    const path = join(dir, "night-watch.db");
    const journal = await SqliteOmegaDurableTaskJournalStore.open(join(dir, "journal.db"));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    /** The first limit call hangs, as if the process died while waiting for the shop. */
    class HangingShop extends MemoryShop {
      override async put(visitorId: string, request: LimitRequest): Promise<PutOutcome> {
        if (this.puts.length === 0) {
          this.puts.push(request);
          await gate;
          return super.put(visitorId, request);
        }
        return super.put(visitorId, request);
      }
    }
    const shop = new HangingShop();
    const lines: string[] = [];
    const a = processOn(path, shop, { journal, lease: leaseFor("process-a", 2001) });
    const b = processOn(path, shop, {
      journal,
      lease: leaseFor("process-b", 2002),
      logger: { info: (m) => lines.push(m), error: (m) => lines.push(m) },
    });
    const incidentId = seedIncident(a.db);
    const dead = a.runner.run(incidentId);
    await until(() => shop.puts.length === 1);
    // Process A is "killed": its lease goes, its call never comes back to it.
    releaseLease(a.db, incidentId, leaseFor("process-a", 2001).owner);

    const result = await b.runner.resume(incidentId);
    expect(result.status).toBe("succeeded");
    expect(listEvents(b.db, { type: "workflow_step_indeterminate" })).toHaveLength(1);
    expect(lines.join("\n")).toMatch(/picked up again from step 3 of 4 \(respond\)/);
    expect(lines.join("\n")).toMatch(/respond step was cut off mid-call/);
    expect(lines).toContain(`incident ${String(incidentId)}: checkpoint saved, every step done`);
    const actions = listActions(b.db);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.status).toBe("done");
    expect(shop.limits.size).toBe(1);
    expect(listEvents(b.db, { type: "action_done" })).toHaveLength(1);

    release();
    await dead;
    journal.close();
    a.db.close();
    b.db.close();
  });
});
