import { join } from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import type { Analysis, LimitRequest, Proposal } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { listActions } from "../db/actions.js";
import { getWorkflow, saveCheckpoint, setWorkflowStatus } from "../db/checkpoints.js";
import { openDatabase, type Db } from "../db/database.js";
import { listEvents } from "../db/events.js";
import { leaseHolder, mayTake, releaseLease, type LeaseOptions } from "../db/leases.js";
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

/** One "process": its own connection to the shared database file, its own runner. */
function processOn(
  path: string,
  shop: MemoryShop,
  extra: Partial<IncidentRunnerOptions> = {},
): { db: Db; runner: ReturnType<typeof createIncidentRunner> } {
  const db = openDatabase(path);
  const advisors = new Advisors({
    provider: scriptedAgents({ analyse: () => flood, propose: () => slow }),
    budget: new ModelBudget(db, { perIncident: 100, perHour: 100 }),
    policy,
  });
  const responder = new Responder(db, { client: shop, now });
  const runner = createIncidentRunner({
    deps: { db, advisors, responder, policy, now },
    ...extra,
  });
  return { db, runner };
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
    expect(isIndeterminate(undefined)).toBe(false);
    expect(isIndeterminate({ error: "its external effect is indeterminate, so" })).toBe(true);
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
