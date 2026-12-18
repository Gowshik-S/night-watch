import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  TRAP_LOG_FILE,
  decoyKeyId,
  newDecoyKey,
  type DecoyKeyRequest,
  type DecoyKeyState,
} from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { applyPolicy } from "./commander/policy.js";
import { loadCursor } from "./db/cursor.js";
import { migrate, openDatabase } from "./db/database.js";
import { MIGRATIONS } from "./db/migrations.js";
import {
  activeDecoyKey,
  listDecoyKeys,
  retiredDecoyKeys,
  rotateDecoyKey,
} from "./db/decoy-keys.js";
import { listEvents } from "./db/events.js";
import type { DecoyKeyClient } from "./responder/decoy-key-client.js";
import { HttpDecoyKeyClient } from "./responder/decoy-key-client.js";
import { DecoyKeyRotator, rotationActionId } from "./responder/decoy-rotator.js";
import { aggregate } from "./sentinel/aggregate.js";
import { detectTriggers } from "./sentinel/detect.js";
import { summarizeEvidence } from "./sentinel/evidence.js";
import {
  TRAP_CURSOR_KEY,
  TrapReader,
  listTrapRequests,
  pruneTrapRequests,
} from "./sentinel/trap-reader.js";
import {
  cleanTempDirs,
  logLine,
  seedIncident,
  signals,
  tempDir,
  testDb,
  testThresholds,
} from "./testing/support.js";

afterEach(() => {
  cleanTempDirs();
});

const BOOT = "0123456789abcdef";

/** A stand-in for the shop's decoy-key endpoint, remembering what it was sent. */
class FakeShop implements DecoyKeyClient {
  puts: DecoyKeyRequest[] = [];
  failNext = 0;
  served: DecoyKeyRequest | undefined;

  put(request: DecoyKeyRequest): Promise<DecoyKeyState> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      return Promise.reject(new Error("shop unreachable"));
    }
    this.puts.push(request);
    this.served = request;
    return Promise.resolve(this.get(true));
  }

  get(applied = false): Promise<DecoyKeyState> {
    return Promise.resolve({
      boot_id: BOOT,
      key_id: decoyKeyId(this.served?.key ?? newDecoyKey()),
      action_id: this.served?.action_id ?? null,
      retired: this.served?.retired.length ?? 0,
      applied,
    });
  }
}

describe("decoy key signals", () => {
  it("counts decoy key uses, flags them, and treats a flagged visitor as touching a decoy", () => {
    const t = testThresholds().sentinel;
    const rows = aggregate(
      [
        logLine({ visitor_id: "v-k", decoy_key_used: true, decoy_key_id: "0123456789ab" }),
        logLine({ visitor_id: "v-k", path: "/something", decoy: true, decoy_name: "env" }),
      ],
      t.bucketMs,
      t.decoyPaths,
    );
    const visitorRow = rows.find((r) => r.subjectKind === "visitor");
    expect(visitorRow).toMatchObject({ decoyKeyUses: 1, decoyHits: 1 });
    const s = signals({ decoy_key_uses: 2 });
    expect(detectTriggers("visitor", s, t)).toContain("decoy_key_used");
    expect(summarizeEvidence("visitor", s, ["decoy_key_used"])).toContain("2 decoy key uses");
  });

  it("allows a trap and a rotation for the visitor, never a trap for a whole address", () => {
    const policy = testThresholds().policy;
    const proposal = { action: "trap" as const, duration_seconds: 60, reason: "Trap it." };
    const analysis = {
      verdict: "attack" as const,
      confidence: 0.9,
      attack_type: "scan" as const,
      evidence: "numbers",
    };
    const thief = (s: Parameters<typeof signals>[0]) => ({
      subjectKind: "visitor" as const,
      subject: "v-k",
      visitorIds: ["v-k"],
      visitorProfiles: [],
      signals: signals(s),
    });
    // A decoy page hit plus a use of the key it held: two decoy touches are enough for a trap.
    const visitor = applyPolicy(
      thief({ decoy_hits: 1, decoy_key_uses: 1 }),
      { ...analysis, verdict: "unclear" },
      proposal,
      policy,
    );
    expect(visitor).toMatchObject({
      action: "trap",
      rules: ["decoy_allows_trap", "decoy_key_rotates"],
      reason: "Trap it.",
      targets: ["v-k"],
    });
    // One touch with an unclear verdict traps no one, but the used key is still replaced.
    const unsure = applyPolicy(
      thief({ decoy_key_uses: 1 }),
      { ...analysis, verdict: "unclear" },
      proposal,
      policy,
    );
    expect(unsure.action).toBe("watch");
    expect(unsure.rules).toEqual([
      "decoy_needs_more_evidence",
      "unclear_never_blocks",
      "decoy_key_rotates",
    ]);
    // Behind an address, only the visitor that used the key is trapped; the address never is.
    const profile = (id: string, decoyKeyUses: number) => ({
      id,
      requests: 10,
      journey: false,
      decoy_hits: 0,
      decoy_key_uses: decoyKeyUses,
    });
    const address = applyPolicy(
      {
        subjectKind: "address",
        subject: "198.51.100.9",
        visitorIds: ["v-a", "v-k"],
        visitorProfiles: [profile("v-a", 0), profile("v-k", 2)],
        signals: signals({ visitors: 2, decoy_key_uses: 2 }),
      },
      analysis,
      proposal,
      policy,
    );
    expect(address).toMatchObject({
      action: "trap",
      targets: ["v-k"],
      rules: ["decoy_allows_trap", "decoy_visitors_only"],
    });
  });
});

describe("rotate_decoy_key", () => {
  it("issues one key per incident, retires the old one, and pushes it once", async () => {
    const { db } = testDb();
    const shop = new FakeShop();
    const rotator = new DecoyKeyRotator(db, { client: shop, now: () => 1_000 });
    const first = seedIncident(db);
    const second = seedIncident(db);
    const a = await rotator.rotateFor(first);
    const again = await rotator.rotateFor(first);
    expect(a).toMatchObject({ created: true, pushStatus: "done" });
    expect(again).toEqual({ ...a, created: false });
    expect(shop.puts).toHaveLength(1);
    const b = await rotator.rotateFor(second);
    expect(b.keyId).not.toBe(a.keyId);
    expect(listDecoyKeys(db).map((k) => [k.keyId, k.status])).toEqual([
      [a.keyId, "retired"],
      [b.keyId, "active"],
    ]);
    expect(shop.puts[1]?.retired.map((key) => decoyKeyId(key))).toEqual([a.keyId]);
    expect(rotationActionId(first)).toMatch(/^nw-key-[0-9a-f]{40}$/);
    expect(listEvents(db, { type: "decoy_key_rotated" })).toHaveLength(2);
    // The old rotation is superseded: running it again pushes nothing.
    expect(await rotator.rotateFor(first)).toMatchObject({ created: false });
    expect(shop.puts).toHaveLength(2);
    expect(retiredDecoyKeys(db)).toHaveLength(1);
  });

  it("rotates again when a new key is used later in the same incident", async () => {
    const { db } = testDb();
    const shop = new FakeShop();
    const rotator = new DecoyKeyRotator(db, { client: shop, now: () => 1_000 });
    const incident = seedIncident(db);
    // The shop's own start-up key is unknown to the database: using it issues the first key.
    const a = await rotator.rotateFor(incident, ["aaaaaaaaaaaa"]);
    expect(a).toMatchObject({ created: true, pushStatus: "done" });
    expect(await rotator.rotateFor(incident, ["aaaaaaaaaaaa"])).toMatchObject({ created: false });
    // The visitor read the new key and used it in the same incident: it is replaced too.
    const b = await rotator.rotateFor(incident, ["aaaaaaaaaaaa", a?.keyId ?? ""]);
    expect(b).toMatchObject({ created: true });
    expect(b?.keyId).not.toBe(a?.keyId);
    expect(b?.actionId).toBe(rotationActionId(incident, a?.keyId));
    // Running it all again (a crash and resume) changes nothing; a retired key needs nothing.
    expect(await rotator.rotateFor(incident, ["aaaaaaaaaaaa", a?.keyId ?? ""])).toEqual({
      ...b,
      created: false,
    });
    expect(await rotator.rotateFor(seedIncident(db), [a?.keyId ?? ""])).toBeUndefined();
    expect(listDecoyKeys(db).map((k) => k.status)).toEqual(["retired", "active"]);
    expect(shop.puts).toHaveLength(2);
  });

  it("keeps old-prefix keys and accepts the neutral prefix after migration 10", () => {
    const path = join(tempDir(), "nw.db");
    const old = openDatabase(
      path,
      MIGRATIONS.filter((m) => m.version < 10),
    );
    const legacy = `nwdecoy_${"c".repeat(32)}`;
    rotateDecoyKey(old, { actionId: "nw-key-legacy", incidentId: null, key: legacy }, 1);
    expect(() => {
      rotateDecoyKey(old, { actionId: "nw-key-new", incidentId: null, key: newDecoyKey() }, 2);
    }).toThrow(/CHECK/);
    migrate(old);
    expect(activeDecoyKey(old)?.key).toBe(legacy);
    rotateDecoyKey(old, { actionId: "nw-key-new", incidentId: null, key: newDecoyKey() }, 2);
    expect(listDecoyKeys(old).map((k) => [k.key.slice(0, 10), k.status])).toEqual([
      [legacy.slice(0, 10), "retired"],
      ["svck_live_", "active"],
    ]);
    expect(() =>
      old
        .prepare(
          "INSERT INTO decoy_keys (key, key_id, action_id, status, push_status, created_at, updated_at) VALUES ('sk_live_x', 'x', 'y', 'retired', 'done', '', '')",
        )
        .run(),
    ).toThrow(/CHECK/);
    old.close();
  });

  it("finishes a rotation a crash left unpushed, and re-pushes after a failure", async () => {
    const { db } = testDb();
    const incident = seedIncident(db);
    // A crash after the key was recorded but before it reached the shop.
    const key = newDecoyKey();
    rotateDecoyKey(db, { actionId: rotationActionId(incident), incidentId: incident, key }, 1);
    const shop = new FakeShop();
    shop.failNext = 1;
    const rotator = new DecoyKeyRotator(db, { client: shop });
    expect(await rotator.rotateFor(incident)).toMatchObject({
      created: false,
      pushStatus: "failed",
    });
    expect(listEvents(db, { type: "decoy_key_push_failed" })).toHaveLength(1);
    expect(await rotator.sync()).toBe(true);
    expect(shop.served?.key).toBe(key);
    expect(await rotator.sync()).toBe(false);
    // The shop restarted and serves its own key again: the active key goes back.
    shop.served = undefined;
    expect(await rotator.sync()).toBe(true);
    expect(listDecoyKeys(db)).toHaveLength(1);
    expect(activeDecoyKey(db)?.key).toBe(key);
  });

  it("records a failure without a client, and does nothing to sync before any key exists", async () => {
    const { db } = testDb();
    const rotator = new DecoyKeyRotator(db, { client: undefined });
    expect(await rotator.sync()).toBe(false);
    const result = await rotator.rotateFor(seedIncident(db));
    expect(result.pushStatus).toBe("failed");
    expect(await rotator.sync()).toBe(false);
    const unreachable = new DecoyKeyRotator(db, {
      client: {
        put: () => Promise.reject(new Error("x")),
        get: () => Promise.reject(new Error("x")),
      },
    });
    expect(await unreachable.sync()).toBe(false);
  });

  it("talks to the shop's internal decoy-key endpoint with the token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const state: DecoyKeyState = {
      boot_id: BOOT,
      key_id: "0123456789ab",
      action_id: "a",
      retired: 0,
      applied: true,
    };
    const client = new HttpDecoyKeyClient("http://shop:3100", "t".repeat(40), (url, init) => {
      calls.push({ url, init });
      return Promise.resolve(Response.json(state, { status: calls.length === 3 ? 409 : 201 }));
    });
    const key = newDecoyKey();
    expect(await client.put({ action_id: "a", key, retired: [] })).toEqual(state);
    expect(await client.get()).toEqual(state);
    await expect(client.put({ action_id: "a", key, retired: [] })).rejects.toThrow("409");
    expect(calls[0]?.url).toBe("http://shop:3100/internal/decoy-key");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toMatch(/^Bearer t+$/);
    const failing = new HttpDecoyKeyClient("http://shop:3100", "t", () =>
      Promise.resolve(new Response("{}", { status: 500 })),
    );
    await expect(failing.get()).rejects.toThrow("500");
  });
});

describe("trap log reader", () => {
  const line = (n: number, visitor: string | null = "v-scan") =>
    JSON.stringify({
      ts: "2026-12-18T02:00:00.000Z",
      seq: n,
      visitor_id: visitor,
      method: "GET",
      path: `/admin/${String(n)}`,
      status: 200,
      headers: { "user-agent": "scanner" },
      body_bytes: 0,
      body_preview: "",
      delay_ms: 10,
    });

  it("copies new lines once, keeps its place, and skips bad or partial lines", () => {
    const { db } = testDb();
    const dir = tempDir("nw-trap-log-");
    const reader = new TrapReader(db, { logDir: dir, now: () => 5 });
    expect(reader.poll()).toEqual({ lines: 0, badLines: 0, pruned: 0 });
    mkdirSync(dir, { recursive: true });
    const file = join(dir, TRAP_LOG_FILE);
    writeFileSync(file, `${line(0)}\nnot json\n{"a":1}\n${line(1, null)}\n${line(2).slice(0, 20)}`);
    expect(reader.poll()).toEqual({ lines: 2, badLines: 2, pruned: 0 });
    expect(reader.poll()).toEqual({ lines: 0, badLines: 0, pruned: 0 });
    appendFileSync(file, `${line(2).slice(20)}\n`);
    expect(reader.poll()).toEqual({ lines: 1, badLines: 0, pruned: 0 });
    expect(listTrapRequests(db).map((r) => r.path)).toEqual(["/admin/0", "/admin/1", "/admin/2"]);
    expect(listTrapRequests(db, "v-scan")).toHaveLength(2);
    expect(listTrapRequests(db)[0]).toMatchObject({ userAgent: "scanner", delayMs: 10 });
    // A new, smaller file is read from the start.
    writeFileSync(file, `${line(9)}\n`);
    expect(reader.poll()).toEqual({ lines: 1, badLines: 0, pruned: 0 });
    expect(loadCursor(db, TRAP_CURSOR_KEY)?.offset).toBe(line(9).length + 1);
  });

  it("never lets a copied trap request be edited", () => {
    const { db } = testDb();
    const dir = tempDir("nw-trap-log-");
    writeFileSync(join(dir, TRAP_LOG_FILE), `${line(0)}\n`);
    new TrapReader(db, { logDir: dir }).poll();
    expect(() => {
      db.exec("UPDATE trap_requests SET path = '/x'");
    }).toThrow(/append-only/);
  });

  it("redacts credentials again before copying, even from a trap that did not", () => {
    const { db } = testDb();
    const dir = tempDir("nw-trap-log-");
    const key = newDecoyKey();
    const fakePassword = "fake-pw-value";
    const raw = JSON.stringify({
      ts: "2026-12-18T02:00:00.000Z",
      seq: 0,
      visitor_id: "v-scan",
      method: "POST",
      path: `/admin/login?token=t0k3n&key=${key}`,
      status: 200,
      headers: { "user-agent": `scanner ${key}`, "x-api-key": "plain-api-key" },
      body_bytes: 30,
      body_preview: JSON.stringify({ username: "admin", password: fakePassword }),
      delay_ms: 10,
    });
    writeFileSync(join(dir, TRAP_LOG_FILE), `${raw}\n`);
    new TrapReader(db, { logDir: dir }).poll();
    const [copied] = listTrapRequests(db);
    const marker = `[decoy-key:${decoyKeyId(key)}]`;
    expect(copied).toMatchObject({
      path: `/admin/login?token=[redacted]&key=${marker}`,
      userAgent: `scanner ${marker}`,
      bodyPreview: '{"username":"admin","password":"[redacted]"}',
    });
    const stored = JSON.stringify(db.prepare("SELECT * FROM trap_requests").all());
    for (const secret of [key, "t0k3n", fakePassword, "plain-api-key"])
      expect(stored).not.toContain(secret);
  });

  it("deletes copied requests older than the retention, and records it", () => {
    const { db } = testDb();
    const dir = tempDir("nw-trap-log-");
    const file = join(dir, TRAP_LOG_FILE);
    const hour = 60 * 60 * 1000;
    let nowMs = Date.parse("2026-12-18T00:00:00.000Z");
    const reader = new TrapReader(db, { logDir: dir, now: () => nowMs, retentionMs: hour });
    writeFileSync(file, `${line(0)}\n${line(1)}\n`);
    expect(reader.poll()).toEqual({ lines: 2, badLines: 0, pruned: 0 });
    nowMs += hour / 2;
    appendFileSync(file, `${line(2)}\n`);
    expect(reader.poll()).toEqual({ lines: 1, badLines: 0, pruned: 0 });
    nowMs += hour / 2 + 1;
    expect(reader.poll()).toEqual({ lines: 0, badLines: 0, pruned: 2 });
    expect(listTrapRequests(db).map((r) => r.path)).toEqual(["/admin/2"]);
    expect(listEvents(db, { type: "trap_requests_pruned" }).map((e) => e.data)).toEqual([
      { rows: 2, before_ms: nowMs - hour },
    ]);
    // Nothing more to delete: no further event.
    expect(reader.poll().pruned).toBe(0);
    expect(listEvents(db, { type: "trap_requests_pruned" })).toHaveLength(1);
    expect(pruneTrapRequests(db, new Date(nowMs + hour).toISOString())).toBe(1);
  });

  it("keeps only one active decoy key in the database", () => {
    const { db } = testDb();
    rotateDecoyKey(db, { actionId: "a", incidentId: null, key: newDecoyKey() }, 1);
    expect(() =>
      db
        .prepare(
          `INSERT INTO decoy_keys (key, key_id, action_id, status, push_status, created_at, updated_at)
           VALUES (?, 'x', 'b', 'active', 'done', 'now', 'now')`,
        )
        .run(newDecoyKey()),
    ).toThrow(/UNIQUE/);
  });
});
