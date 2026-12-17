import type {
  ActionStateResponse,
  CommanderAction,
  Limit,
  LimitListResponse,
  LimitRequest,
} from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { listActions, recordAction } from "../db/actions.js";
import type { Db } from "../db/database.js";
import { recordDecision } from "../db/decisions.js";
import { listEvents } from "../db/events.js";
import { requireIncident } from "../db/incidents.js";
import { cleanTempDirs, seedIncident, signals, testDb } from "../testing/support.js";
import type { LimitsClient, PutOutcome } from "./limits-client.js";
import { Responder, actionId, targetsFor } from "./responder.js";

afterEach(cleanTempDirs);

/** An in-memory demo shop limits API. */
class FakeShop implements LimitsClient {
  readonly limits = new Map<string, Limit>();
  readonly puts: { visitorId: string; request: LimitRequest }[] = [];
  answer: PutOutcome | Error | undefined;
  listFails = false;
  bootId = "1111111111111111";

  put(visitorId: string, request: LimitRequest): Promise<PutOutcome> {
    this.puts.push({ visitorId, request });
    if (this.answer instanceof Error) return Promise.reject(this.answer);
    if (this.answer !== undefined) return Promise.resolve(this.answer);
    const known = [...this.limits.values()].some((l) => l.action_id === request.action_id);
    this.limits.set(visitorId, {
      visitor_id: visitorId,
      created_at: new Date(0).toISOString(),
      ...request,
    });
    return Promise.resolve({ status: known ? "unchanged" : "applied", state: "active" });
  }

  list(): Promise<LimitListResponse> {
    return this.listFails
      ? Promise.reject(new Error("shop down"))
      : Promise.resolve({ boot_id: this.bootId, limits: [...this.limits.values()] });
  }

  byAction(actionId: string): Promise<ActionStateResponse> {
    const limit = [...this.limits.values()].find((l) => l.action_id === actionId) ?? null;
    return Promise.resolve({
      boot_id: this.bootId,
      action_id: actionId,
      state: limit === null ? "unknown" : "active",
      applied: false,
      limit,
    });
  }

  /** A restart: a new boot ID and no limits (they lived in memory). */
  restart(bootId: string): void {
    this.bootId = bootId;
    this.limits.clear();
  }
}

let clock = 1_000_000;
const now = (): number => clock;

function decide(
  db: Db,
  incidentId: number,
  action: CommanderAction,
  duration = 60,
  revision = 1,
): number {
  return recordDecision(
    db,
    {
      incidentId,
      incidentRevision: revision,
      analysis: { verdict: "attack", confidence: 0.9, attack_type: "flood", evidence: "numbers" },
      analysisSource: "rules",
      proposal: { action, duration_seconds: duration, reason: "why" },
      proposalSource: "rules",
      finalAction: action,
      finalDurationSeconds: duration,
      policyRules: [],
      reason: "why",
      notes: "",
    },
    clock,
  ).decision.id;
}

function setup(client: LimitsClient | undefined = new FakeShop()) {
  clock = 1_000_000;
  const { db } = testDb();
  return { db, responder: new Responder(db, { client, maxTargets: 2, now }) };
}

describe("actionId", () => {
  it("is deterministic and fits the shop's identifier rules", () => {
    expect(actionId(1, "slow_down", "v-1", 3)).toBe(actionId(1, "slow_down", "v-1", 3));
    expect(actionId(1, "slow_down", "v-1", 3)).not.toBe(actionId(1, "slow_down", "v-1", 4));
    expect(actionId(1, "slow_down", "v-1", 3)).toMatch(/^nw-[0-9a-f]{40}$/);
  });

  it("targets the visitor, or the busiest visitors behind an address", () => {
    const address = {
      subjectKind: "address" as const,
      subject: "net",
      visitorIds: ["a", "b", "c"],
    };
    expect(targetsFor(address, "slow_down", 2)).toEqual(["a", "b"]);
    expect(targetsFor(address, "watch", 2)).toEqual(["net"]);
    expect(targetsFor({ subjectKind: "visitor", subject: "v", visitorIds: [] }, "trap", 2)).toEqual(
      ["v"],
    );
  });
});

describe("Responder.respond", () => {
  it("applies a limit once, however often it runs", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    const incidentId = seedIncident(db, { subject: "v-flood" });
    const decisionId = decide(db, incidentId, "slow_down", 60);
    const first = await responder.respond(decisionId);
    const second = await responder.respond(decisionId);
    expect(first).toEqual(second);
    expect(first.actions).toEqual([
      {
        actionId: actionId(incidentId, "slow_down", "v-flood", decisionId),
        target: "v-flood",
        status: "done",
      },
    ]);
    expect(shop.puts).toHaveLength(1);
    expect(shop.puts[0]?.request).toEqual({
      action_id: actionId(incidentId, "slow_down", "v-flood", decisionId),
      kind: "slow_down",
      expires_at: new Date(clock + 60_000).toISOString(),
    });
    expect(requireIncident(db, incidentId).status).toBe("acted");
    expect(listEvents(db, { incidentId }).map((e) => e.type)).toEqual([
      "incident_opened",
      "decision_recorded",
      "action_starting",
      "action_done",
      "incident_status",
    ]);
    db.close();
  });

  it("slows each of an address's busiest visitors", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    const incidentId = seedIncident(db, {
      subjectKind: "address",
      subject: "net-1",
      visitorIds: ["v-1", "v-2", "v-3"],
      signals: signals({ visitors: 3 }),
    });
    await responder.respond(decide(db, incidentId, "slow_down"));
    expect(shop.puts.map((p) => p.visitorId)).toEqual(["v-1", "v-2"]);
    db.close();
  });

  it.each([
    ["watch", "watching"],
    ["escalate", "escalated"],
    ["request_fix", "fix_requested"],
  ] as const)("records %s without calling the shop", async (action, status) => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    const incidentId = seedIncident(db);
    const result = await responder.respond(decide(db, incidentId, action, 0));
    expect(result.actions.map((a) => a.status)).toEqual(["recorded"]);
    expect(shop.puts).toHaveLength(0);
    expect(requireIncident(db, incidentId).status).toBe(status);
    db.close();
  });

  it("marks a limit the shop refuses as failed and leaves the incident for the morning", async () => {
    const shop = new FakeShop();
    shop.answer = { status: "rejected", httpStatus: 409, reason: "action_id already used" };
    const { db, responder } = setup(shop);
    const incidentId = seedIncident(db);
    const result = await responder.respond(decide(db, incidentId, "trap"));
    expect(result.actions[0]?.status).toBe("failed");
    expect(listActions(db)[0]?.error).toBe("shop answered 409: action_id already used");
    expect(requireIncident(db, incidentId).status).toBe("escalated");
    db.close();
  });

  it("marks a limit failed when the shop can't be reached or isn't configured", async () => {
    const shop = new FakeShop();
    shop.answer = new Error("ECONNREFUSED");
    const { db, responder } = setup(shop);
    await responder.respond(decide(db, seedIncident(db), "slow_down"));
    expect(listActions(db)[0]).toMatchObject({ status: "failed", error: "ECONNREFUSED" });

    const off = new Responder(db, { client: undefined, maxTargets: 1, now });
    await off.respond(decide(db, seedIncident(db), "slow_down"));
    expect(listActions(db)[1]).toMatchObject({
      status: "failed",
      error: "internal limits API is not configured",
    });
    db.close();
  });

  it("does not touch an incident that was closed meanwhile", async () => {
    const { db, responder } = setup();
    const incidentId = seedIncident(db);
    const decisionId = decide(db, incidentId, "watch", 0);
    db.prepare("UPDATE incidents SET status = 'closed' WHERE id = ?").run(incidentId);
    await responder.respond(decisionId);
    expect(requireIncident(db, incidentId).status).toBe("closed");
    db.close();
  });
});

describe("Responder.reconcile", () => {
  function starting(db: Db, incidentId: number, target: string, expiresAtMs: number): string {
    const decisionId = decide(db, incidentId, "slow_down", 60, Math.floor(Math.random() * 1e6) + 2);
    const id = actionId(incidentId, "slow_down", target, decisionId);
    recordAction(
      db,
      {
        actionId: id,
        decisionId,
        incidentId,
        kind: "slow_down",
        target,
        status: "starting",
        expiresAtMs,
      },
      clock,
    );
    return id;
  }

  it("marks a starting action done when the shop already has its limit", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    const id = starting(db, seedIncident(db), "v-1", clock + 60_000);
    shop.limits.set("v-1", {
      visitor_id: "v-1",
      action_id: id,
      kind: "slow_down",
      created_at: "x",
      expires_at: "y",
    });
    expect((await responder.reconcile()).map((a) => a.status)).toEqual(["done"]);
    expect(shop.puts).toHaveLength(0);
    expect(listEvents(db, { type: "action_reconciled" })).toHaveLength(1);
    db.close();
  });

  it("applies a starting action the shop never got, with the same action_id", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    const id = starting(db, seedIncident(db), "v-2", clock + 60_000);
    expect((await responder.reconcile()).map((a) => a.status)).toEqual(["done"]);
    expect(shop.puts.map((p) => p.request.action_id)).toEqual([id]);
    db.close();
  });

  it("marks a starting action expired when its time has already passed", async () => {
    const { db, responder } = setup();
    starting(db, seedIncident(db), "v-3", clock - 1);
    expect((await responder.reconcile()).map((a) => a.status)).toEqual(["expired"]);
    db.close();
  });

  it("leaves starting actions alone while the shop is unreachable", async () => {
    const shop = new FakeShop();
    shop.listFails = true;
    const { db, responder } = setup(shop);
    starting(db, seedIncident(db), "v-4", clock + 60_000);
    expect(await responder.reconcile()).toEqual([]);
    expect(listActions(db, { status: "starting" })).toHaveLength(1);
    db.close();
  });

  it("has nothing to do without starting actions, and fails them without a shop", async () => {
    const { db, responder } = setup();
    expect(await responder.reconcile()).toEqual([]);
    const off = new Responder(db, { client: undefined, maxTargets: 1, now });
    starting(db, seedIncident(db), "v-5", clock + 60_000);
    expect((await off.reconcile()).map((a) => a.status)).toEqual(["failed"]);
    db.close();
  });
});

describe("Responder.syncShop", () => {
  it("records the shop's boot ID the first time and does nothing while it stays the same", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    expect(await responder.syncShop()).toEqual({
      bootId: shop.bootId,
      restarted: false,
      reapplied: [],
      lost: [],
    });
    expect(await responder.syncShop()).toMatchObject({ restarted: false });
    expect(listEvents(db, { type: "shop_boot_seen" })).toHaveLength(1);
    expect(listEvents(db, { type: "shop_restarted" })).toHaveLength(0);
    db.close();
  });

  it("re-applies still-valid limits with the same action_id after a shop restart", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    await responder.syncShop();
    const longId = seedIncident(db, { subject: "v-long" });
    const shortId = seedIncident(db, { subject: "v-short" });
    await responder.respond(decide(db, longId, "slow_down", 600));
    await responder.respond(decide(db, shortId, "slow_down", 30));
    const [long, short] = listActions(db);
    clock += 60_000;
    shop.restart("2222222222222222");

    const sync = await responder.syncShop();
    expect(sync).toEqual({
      bootId: "2222222222222222",
      restarted: true,
      reapplied: [long?.actionId],
      lost: [],
    });
    // Only the limit that is still valid comes back, with its original action_id and expiry.
    expect(shop.puts.at(-1)?.request).toEqual({
      action_id: long?.actionId,
      kind: "slow_down",
      expires_at: new Date(1_000_000 + 600_000).toISOString(),
    });
    expect(shop.limits.get("v-long")?.action_id).toBe(long?.actionId);
    expect(shop.limits.has("v-short")).toBe(false);
    expect(listEvents(db, { type: "shop_restarted" })[0]?.data).toEqual({
      boot_id: "2222222222222222",
      previous_boot_id: "1111111111111111",
      limits_lost: 1,
    });
    expect(listEvents(db, { type: "action_reapplied" }).map((e) => e.actionId)).toEqual([
      long?.actionId,
    ]);
    expect(short?.status).toBe("done");
    // Running it again changes nothing: the boot ID is now known.
    expect(await responder.syncShop()).toMatchObject({ restarted: false });
    expect(shop.puts).toHaveLength(3);
    db.close();
  });

  it("marks a limit failed when it can't be applied again, and skips limits the shop still has", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    await responder.syncShop();
    await responder.respond(decide(db, seedIncident(db, { subject: "v-a" }), "slow_down", 600));
    await responder.respond(decide(db, seedIncident(db, { subject: "v-b" }), "slow_down", 600));
    const [a, b] = listActions(db);
    const kept = shop.limits.get("v-b");
    shop.restart("3333333333333333");
    if (kept !== undefined) shop.limits.set("v-b", kept);
    shop.answer = { status: "rejected", httpStatus: 500, reason: "boom" };
    const sync = await responder.syncShop();
    expect(sync).toMatchObject({ restarted: true, reapplied: [], lost: [a?.actionId] });
    expect(listActions(db).map((x) => x.status)).toEqual(["failed", "done"]);
    expect(listActions(db)[0]?.error).toMatch(
      /lost when the demo shop restarted: shop answered 500/,
    );
    expect(listEvents(db, { type: "action_reapply_failed" })).toHaveLength(1);
    expect(b?.actionId).toBe(kept?.action_id);
    db.close();
  });

  it("treats an `expired` answer as expired, and a network error as a failure", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    await responder.syncShop();
    await responder.respond(decide(db, seedIncident(db, { subject: "v-x" }), "slow_down", 600));
    await responder.respond(decide(db, seedIncident(db, { subject: "v-y" }), "slow_down", 600));
    shop.restart("4444444444444444");
    const [, y] = listActions(db);
    let calls = 0;
    shop.put = () => {
      calls += 1;
      return calls === 1
        ? Promise.resolve({ status: "unchanged", state: "expired" })
        : Promise.reject(new Error("ECONNRESET"));
    };
    expect(await responder.syncShop()).toMatchObject({ reapplied: [], lost: [y?.actionId] });
    expect(listActions(db).map((x) => x.status)).toEqual(["expired", "failed"]);
    db.close();
  });

  it("does nothing without a client or while the shop is unreachable", async () => {
    const shop = new FakeShop();
    shop.listFails = true;
    const { db, responder } = setup(shop);
    expect(await responder.syncShop()).toEqual({
      bootId: undefined,
      restarted: false,
      reapplied: [],
      lost: [],
    });
    const off = new Responder(db, { client: undefined, maxTargets: 1, now });
    expect((await off.syncShop()).bootId).toBeUndefined();
    expect(listEvents(db, { type: "shop_boot_seen" })).toHaveLength(0);
    db.close();
  });

  it("marks a limit expired when the shop says it already expired", async () => {
    const shop = new FakeShop();
    shop.answer = { status: "unchanged", state: "expired" };
    const { db, responder } = setup(shop);
    await responder.respond(decide(db, seedIncident(db), "slow_down", 60));
    expect(listActions(db)[0]).toMatchObject({
      status: "expired",
      error: "the shop reports it already expired",
    });
    db.close();
  });
});

describe("Responder.recordExpired", () => {
  it("records an expired event when a limit's time passes, and closes the incident", async () => {
    const { db, responder } = setup();
    const incidentId = seedIncident(db);
    await responder.respond(decide(db, incidentId, "slow_down", 60));
    expect(responder.recordExpired()).toEqual([]);
    clock += 60_000;
    const [expired] = responder.recordExpired();
    expect(expired).toBeDefined();
    expect(listActions(db)[0]?.status).toBe("expired");
    expect(listEvents(db, { type: "action_expired" }).map((e) => e.actionId)).toEqual([expired]);
    expect(requireIncident(db, incidentId).status).toBe("closed");
    expect(responder.recordExpired()).toEqual([]);
    db.close();
  });
});
