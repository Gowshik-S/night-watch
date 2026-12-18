import { afterEach, describe, expect, it } from "vitest";
import { recordLimit, setActionStatus, trapEventFor, type ActionRecord } from "./db/actions.js";
import type { Db } from "./db/database.js";
import { recordDecision } from "./db/decisions.js";
import { listEvents } from "./db/events.js";
import { decoyHits } from "./sentinel/decoy-events.js";
import { Sentinel } from "./sentinel/sentinel.js";
import {
  appendLog,
  cleanTempDirs,
  logLine,
  seedIncident,
  tempDir,
  testDb,
  testThresholds,
} from "./testing/support.js";

afterEach(cleanTempDirs);

const DECOYS = new Set(["/.env"]);

describe("decoy_hit events", () => {
  it("groups decoy hits and key uses per visitor, never naming the key itself", () => {
    const hits = decoyHits(
      [
        logLine({ visitor_id: "v-a", path: "/shops" }),
        logLine({ visitor_id: "v-a", path: "/.env" }),
        logLine({ visitor_id: "v-b", path: "/x\u0001", decoy: true }),
        logLine({ visitor_id: "v-a", path: "/.env" }),
        logLine({ visitor_id: "v-a", decoy_key_used: true, decoy_key_id: "0123456789ab" }),
        logLine({ visitor_id: "v-a", decoy_key_used: true, decoy_key_id: "ba9876543210" }),
        logLine({ visitor_id: "v-c", decoy_key_used: true }),
      ],
      DECOYS,
    );
    expect(hits).toEqual([
      { visitor: "v-a", path: "/.env", key_id: "0123456789ab", hits: 2, key_uses: 2 },
      { visitor: "v-b", path: "/x?", hits: 1, key_uses: 0 },
      { visitor: "v-c", path: "/shops", hits: 0, key_uses: 1 },
    ]);
    expect(decoyHits([logLine()], DECOYS)).toEqual([]);
  });

  it("appends them in Sentinel's transaction, so a crash never records them twice", () => {
    const { db } = testDb();
    const logDir = tempDir("nw-logs-");
    const thresholds = testThresholds().sentinel;
    appendLog(logDir, [
      logLine({ visitor_id: "v-scan", path: "/.env", status: 404 }),
      logLine({ visitor_id: "v-scan", path: "/.git/config", status: 404 }),
    ]);
    const crashing = new Sentinel(db, {
      logDir,
      thresholds,
      beforeCursorSave: () => {
        throw new Error("power cut");
      },
    });
    expect(() => crashing.poll()).toThrow("power cut");
    expect(listEvents(db, { type: "decoy_hit" })).toEqual([]);

    const sentinel = new Sentinel(db, { logDir, thresholds });
    sentinel.poll();
    sentinel.poll();
    const events = listEvents(db, { type: "decoy_hit" });
    expect(events.map((e) => e.data)).toEqual([
      { visitor: "v-scan", path: "/.env", hits: 2, key_uses: 0 },
    ]);
    db.close();
  });
});

function seedLimit(db: Db, kind: "trap" | "slow_down"): ActionRecord {
  const incidentId = seedIncident(db);
  const { decision } = recordDecision(
    db,
    {
      incidentId,
      incidentRevision: 1,
      analysis: { verdict: "attack", confidence: 0.9, attack_type: "scan", evidence: "decoys" },
      analysisSource: "rules",
      proposal: { action: kind, duration_seconds: 60, reason: "limit it" },
      proposalSource: "rules",
      finalAction: kind,
      finalDurationSeconds: 60,
      policyRules: [],
      reason: "limit it",
      notes: "",
      targets: ["v-1"],
    },
    1_000,
  );
  return recordLimit(
    db,
    {
      actionId: `nw-${kind}`,
      decisionId: decision.id,
      incidentId,
      kind,
      target: "v-1",
      expiresAtMs: 61_000,
    },
    1_000,
  ).action;
}

describe("visitor_trapped and trap_expired events", () => {
  it("records a visitor going into the trap and coming out, once each", () => {
    const { db } = testDb();
    const trap = seedLimit(db, "trap");
    setActionStatus(db, trap.actionId, "done", 2_000);
    setActionStatus(db, trap.actionId, "done", 2_500);
    setActionStatus(db, trap.actionId, "expired", 61_000);
    expect(listEvents(db, { type: "visitor_trapped" })).toMatchObject([
      { actionId: "nw-trap", data: { visitor: "v-1", expires_at_ms: 61_000 } },
    ]);
    expect(listEvents(db, { type: "trap_expired" })).toMatchObject([
      { actionId: "nw-trap", data: { visitor: "v-1", reason: "expired" } },
    ]);
    db.close();
  });

  it("says nothing for slow-downs, or for a trap that was never applied", () => {
    const { db } = testDb();
    const slow = seedLimit(db, "slow_down");
    setActionStatus(db, slow.actionId, "done", 2_000);
    expect(listEvents(db, { type: "visitor_trapped" })).toEqual([]);
    const trap = { ...slow, kind: "trap" as const, status: "starting" as const };
    expect(trapEventFor(trap, "expired")).toBeUndefined();
    expect(trapEventFor(trap, "failed")).toBeUndefined();
    expect(trapEventFor({ ...trap, status: "done" }, "superseded")).toMatchObject({
      type: "trap_expired",
      data: { visitor: "v-1", reason: "superseded" },
    });
    db.close();
  });
});
