import type {
  ActionState,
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
import { requireIncident, upsertIncident } from "../db/incidents.js";
import { cleanTempDirs, seedIncident, signals, testDb } from "../testing/support.js";
import type { LimitsClient, PutOutcome } from "./limits-client.js";
import { Responder, actionId } from "./responder.js";

afterEach(cleanTempDirs);

/** An in-memory demo shop limits API. */
class FakeShop implements LimitsClient {
  readonly limits = new Map<string, Limit>();
  readonly puts: { visitorId: string; request: LimitRequest }[] = [];
  answer: PutOutcome | Error | undefined;
  /** The shop can't be reached: every call fails. */
  listFails = false;
  /** What `byAction` reports instead of the real state. */
  state: ActionState | undefined;
  bootId = "1111111111111111";

  put(visitorId: string, request: LimitRequest): Promise<PutOutcome> {
    this.puts.push({ visitorId, request });
    if (this.listFails) return Promise.reject(new Error("ECONNREFUSED"));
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
    if (this.listFails) return Promise.reject(new Error("shop down"));
    const limit = [...this.limits.values()].find((l) => l.action_id === actionId) ?? null;
    return Promise.resolve({
      boot_id: this.bootId,
      action_id: actionId,
      state: this.state ?? (limit === null ? "unknown" : "active"),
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
  targets: readonly string[] = [requireIncident(db, incidentId).subject],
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
      targets,
    },
    clock,
  ).decision.id;
}

function setup(client: LimitsClient | undefined = new FakeShop()) {
  clock = 1_000_000;
  const { db } = testDb();
  return { db, responder: new Responder(db, { client, now }) };
}

describe("actionId", () => {
  it("is deterministic and fits the shop's identifier rules", () => {
    expect(actionId(1, "slow_down", "v-1", 3)).toBe(actionId(1, "slow_down", "v-1", 3));
    expect(actionId(1, "slow_down", "v-1", 3)).not.toBe(actionId(1, "slow_down", "v-1", 4));
    expect(actionId(1, "slow_down", "v-1", 3)).toMatch(/^nw-[0-9a-f]{40}$/);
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

  it("limits the targets stored with the decision, never the live incident's visitors", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    const evidence = {
      subjectKind: "address" as const,
      subject: "net-1",
      address: "net-1",
      triggers: ["busy_address" as const],
      signals: signals({ visitors: 3 }),
      visitorIds: ["v-1", "v-2", "v-3"],
      summary: "Busy.",
      seenMs: 1_000,
    };
    const incidentId = upsertIncident(db, evidence, 50, clock).id;
    const decisionId = decide(db, incidentId, "slow_down", 60, 1, ["v-1", "v-2"]);
    // New evidence arrives between the decision and the respond step.
    upsertIncident(db, { ...evidence, visitorIds: ["v-9", "v-8"] }, 50, clock);
    await responder.respond(decisionId);
    expect(shop.puts.map((p) => p.visitorId)).toEqual(["v-1", "v-2"]);
    db.close();
  });

  it("applies a fix request's slow_down to its targets", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    const incidentId = seedIncident(db, { subject: "v-guess" });
    const result = await responder.respond(decide(db, incidentId, "request_fix", 300));
    expect(result.actions).toEqual([
      {
        actionId: actionId(incidentId, "slow_down", "v-guess", 1),
        target: "v-guess",
        status: "done",
      },
    ]);
    expect(shop.puts[0]?.request.kind).toBe("slow_down");
    expect(requireIncident(db, incidentId).status).toBe("fix_requested");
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

  it("keeps a limit starting while the shop is briefly down, then applies it once", async () => {
    const shop = new FakeShop();
    shop.listFails = true;
    const { db, responder } = setup(shop);
    const incidentId = seedIncident(db, { subject: "v-down" });
    const result = await responder.respond(decide(db, incidentId, "slow_down"));
    expect(result.actions[0]?.status).toBe("starting");
    expect(listActions(db)[0]).toMatchObject({ status: "starting", error: "ECONNREFUSED" });
    // Not escalated: the shop may come back.
    expect(requireIncident(db, incidentId).status).toBe("open");
    // Still down on the next tick: still starting.
    expect(await responder.reconcile()).toEqual([]);
    expect(listEvents(db, { type: "action_unreachable" })).toHaveLength(2);

    shop.listFails = false;
    expect((await responder.reconcile()).map((a) => a.status)).toEqual(["done"]);
    expect(shop.limits.get("v-down")?.action_id).toBe(result.actions[0]?.actionId);
    expect(requireIncident(db, incidentId).status).toBe("acted");
    expect(await responder.reconcile()).toEqual([]);
    expect(shop.limits.size).toBe(1);
    db.close();
  });

  it("retries a limit the shop answered with a 5xx", async () => {
    const shop = new FakeShop();
    shop.answer = { status: "rejected", httpStatus: 503, reason: "busy" };
    const { db, responder } = setup(shop);
    await responder.respond(decide(db, seedIncident(db), "slow_down"));
    expect(listActions(db)[0]).toMatchObject({
      status: "starting",
      error: "shop answered 503: busy",
    });
    shop.answer = undefined;
    expect((await responder.reconcile()).map((a) => a.status)).toEqual(["done"]);
    db.close();
  });

  it("marks a limit failed when the limits API isn't configured", async () => {
    const { db } = setup();
    const off = new Responder(db, { client: undefined, now });
    await off.respond(decide(db, seedIncident(db), "slow_down"));
    expect(listActions(db)[0]).toMatchObject({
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
    const off = new Responder(db, { client: undefined, now });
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
    const off = new Responder(db, { client: undefined, now });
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

describe("Responder with several limits on one visitor", () => {
  it("skips a limit that a stronger or longer one already covers, and records why", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    const address = seedIncident(db, { subjectKind: "address", subject: "net-2" });
    const visitor = seedIncident(db, { subject: "v-both" });
    await responder.respond(decide(db, visitor, "slow_down", 600));
    // The address incident decides a shorter slow_down on the same visitor: skipped.
    const shorter = await responder.respond(
      decide(db, address, "slow_down", 60, 1, ["v-both", "v-other"]),
    );
    expect(shorter.actions.map((a) => [a.target, a.status])).toEqual([
      ["v-both", "skipped"],
      ["v-other", "done"],
    ]);
    expect(shop.puts.map((p) => p.visitorId)).toEqual(["v-both", "v-other"]);
    const [skipped] = listEvents(db, { type: "action_skipped" });
    expect(skipped?.data.reason).toMatch(/^covered by slow_down nw-/);
    // Skipped still counts as applied: the incident is acted on, not escalated.
    expect(requireIncident(db, address).status).toBe("acted");
    db.close();
  });

  it("lets a stronger limit replace a weaker one, and never the other way round", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    const incidentId = seedIncident(db, { subject: "v-scan" });
    await responder.respond(decide(db, incidentId, "slow_down", 600, 1));
    await responder.respond(decide(db, incidentId, "trap", 60, 2));
    expect(listActions(db).map((a) => [a.kind, a.status])).toEqual([
      ["slow_down", "superseded"],
      ["trap", "done"],
    ]);
    expect(listEvents(db, { type: "action_superseded" })).toHaveLength(1);
    // A longer slow_down does not override the trap.
    await responder.respond(decide(db, incidentId, "slow_down", 3_000, 3));
    expect(listActions(db).at(-1)?.status).toBe("skipped");
    expect(shop.limits.get("v-scan")?.kind).toBe("trap");
    expect(shop.puts).toHaveLength(2);
    db.close();
  });

  it("applies a longer limit of the same kind", async () => {
    const shop = new FakeShop();
    const { db, responder } = setup(shop);
    const incidentId = seedIncident(db, { subject: "v-long" });
    await responder.respond(decide(db, incidentId, "slow_down", 60, 1));
    await responder.respond(decide(db, incidentId, "slow_down", 600, 2));
    expect(listActions(db).map((a) => a.status)).toEqual(["superseded", "done"]);
    db.close();
  });
});

describe("Responder.reconcile with what the shop knows", () => {
  async function startingAction(shop: FakeShop) {
    const { db, responder } = setup(shop);
    shop.listFails = true;
    await responder.respond(decide(db, seedIncident(db, { subject: "v-r" }), "slow_down"));
    shop.listFails = false;
    return { db, responder };
  }

  it.each([
    ["replaced", "superseded"],
    ["expired", "expired"],
    ["removed", "expired"],
  ] as const)("records a %s action as %s", async (state, status) => {
    const shop = new FakeShop();
    const { db, responder } = await startingAction(shop);
    shop.state = state;
    expect((await responder.reconcile()).map((a) => a.status)).toEqual([status]);
    expect(shop.puts).toHaveLength(1);
    db.close();
  });

  it("treats a put answered `unknown` as not settled yet", async () => {
    const shop = new FakeShop();
    const { db, responder } = await startingAction(shop);
    shop.answer = { status: "unchanged", state: "unknown" };
    expect(await responder.reconcile()).toEqual([]);
    expect(listActions(db)[0]?.status).toBe("starting");
    db.close();
  });
});
