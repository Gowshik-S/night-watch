import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanTempDirs, signals, tempDir, testDb } from "../testing/support.js";
import { recordAction } from "./actions.js";
import { inTransaction, migrate, openDatabase, pragmaValue } from "./database.js";
import { recordDecision } from "./decisions.js";
import { appendEvent, listEvents } from "./events.js";
import { upsertIncident } from "./incidents.js";
import { MIGRATIONS } from "./migrations.js";
import { countWindows, pruneWindows } from "./windows.js";

afterEach(cleanTempDirs);

function seedDecision(db: ReturnType<typeof testDb>["db"]): {
  incidentId: number;
  decisionId: number;
} {
  const { id } = upsertIncident(
    db,
    {
      subjectKind: "visitor",
      subject: "v-1",
      address: "192.0.2.1",
      triggers: ["high_rate"],
      signals: signals(),
      visitorIds: ["v-1"],
      summary: "One visitor.",
      seenMs: 1_000,
    },
    10,
    1_000,
  );
  const { decision } = recordDecision(
    db,
    {
      incidentId: id,
      incidentRevision: 1,
      analysis: { verdict: "attack", confidence: 0.9, attack_type: "flood", evidence: "fast" },
      analysisSource: "rules",
      proposal: { action: "slow_down", duration_seconds: 60, reason: "slow it" },
      proposalSource: "rules",
      finalAction: "slow_down",
      finalDurationSeconds: 60,
      policyRules: [],
      reason: "slow it",
      notes: "",
      targets: ["v-1"],
    },
    1_000,
  );
  return { incidentId: id, decisionId: decision.id };
}

describe("database", () => {
  it("turns on WAL, full sync, foreign keys and a busy timeout", () => {
    const { db } = testDb();
    expect(pragmaValue(db, "journal_mode")).toBe("wal");
    expect(pragmaValue(db, "synchronous")).toBe(2);
    expect(pragmaValue(db, "foreign_keys")).toBe(1);
    expect(pragmaValue(db, "busy_timeout")).toBe(5000);
    db.close();
  });

  it("applies migrations once, and again finds nothing to do", () => {
    const { db, path } = testDb();
    expect(migrate(db)).toEqual([]);
    db.close();
    const again = openDatabase(path);
    expect(migrate(again)).toEqual([]);
    again.close();
    const fresh = openDatabase(join(tempDir(), "nested", "fresh.db"), []);
    expect(migrate(fresh, MIGRATIONS)).toEqual(MIGRATIONS.map((m) => m.version));
    fresh.close();
  });

  it("gives every migration a unique, strictly increasing version", () => {
    const versions = MIGRATIONS.map((m) => m.version);
    expect(versions[0]).toBe(1);
    versions.slice(1).forEach((version, i) => {
      expect(version).toBe((versions[i] ?? 0) + 1);
    });
  });

  it("keeps existing actions when version 3 rebuilds the table", () => {
    const db = openDatabase(join(tempDir(), "v2.db"), MIGRATIONS.slice(0, 2));
    db.exec(`
      INSERT INTO incidents (id, subject_kind, subject, address, status, revision, triggers, signals,
        visitor_ids, evidence, first_seen_ms, last_seen_ms, opened_at, updated_at)
        VALUES (1, 'visitor', 'v-1', 'a', 'acted', 1, '[]', '{}', '[]', 'e', 0, 0, 'n', 'n');
      INSERT INTO decisions (id, incident_id, decision_key, incident_revision, verdict, confidence,
        attack_type, analysis_evidence, analysis_source, proposed_action, proposed_duration_seconds,
        proposal_reason, proposal_source, final_action, final_duration_seconds, policy_rules, reason,
        notes, created_at)
        VALUES (1, 1, 'k', 1, 'attack', 0.9, 'flood', 'e', 'rules', 'slow_down', 60, 'r', 'rules',
          'slow_down', 60, '[]', 'r', '', 'n');
      INSERT INTO actions (action_id, decision_id, incident_id, kind, target, status, expires_at_ms,
        created_at, updated_at) VALUES ('nw-1', 1, 1, 'slow_down', 'v-1', 'done', 5, 'n', 'n');
    `);
    expect(migrate(db, MIGRATIONS.slice(0, 3))).toEqual([3]);
    expect(db.prepare("SELECT action_id, status FROM actions").all()).toEqual([
      { action_id: "nw-1", status: "done" },
    ]);
    expect(db.prepare("SELECT targets FROM decisions").get()).toEqual({ targets: "[]" });
    db.prepare("UPDATE actions SET status = 'superseded'").run();
    expect(() => db.prepare("UPDATE actions SET status = 'bogus'").run()).toThrow(/CHECK/);
    db.close();
  });

  it("rejects a wrong type in a STRICT table", () => {
    const { db } = testDb();
    expect(() =>
      db
        .prepare(
          "INSERT INTO log_cursor (file, segment, byte_offset, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run("requests", "requests-0123456789abcdef-00000000.jsonl", "not a number", "now"),
    ).toThrow(/cannot store TEXT value in INTEGER column/);
    db.close();
  });

  it("never lets an event be updated or deleted", () => {
    const { db } = testDb();
    const id = appendEvent(db, { type: "model_call", data: { units: 1 } }, 1_000);
    expect(() => db.prepare("UPDATE events SET type = 'x' WHERE id = ?").run(id)).toThrow(
      /append-only/,
    );
    expect(() => db.prepare("DELETE FROM events WHERE id = ?").run(id)).toThrow(/append-only/);
    expect(listEvents(db, { type: "model_call" })).toHaveLength(1);
    db.close();
  });

  it("never lets a traffic window be edited, but prunes old ones", () => {
    const { db } = testDb();
    db.prepare(
      `INSERT INTO traffic_windows (window_start_ms, window_ms, subject_kind, subject, address, requests, limited, errors,
         login_attempts, failed_logins, decoy_hits, browse, account, uploads, orders, other, req_bytes, res_bytes,
         duration_ms, max_duration_ms, ua_browser, ua_script, ua_unknown, path_counts, created_at)
       VALUES (0, 1000, 'visitor', 'v', 'a', 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, '{}', 'now')`,
    ).run();
    expect(() => db.prepare("UPDATE traffic_windows SET requests = 2").run()).toThrow(
      /append-only/,
    );
    expect(pruneWindows(db, 0)).toBe(0);
    expect(pruneWindows(db, 1_000)).toBe(1);
    expect(countWindows(db)).toBe(0);
    db.close();
  });

  it("lets only old trap requests be deleted from version 9 on, never edited", () => {
    const db = openDatabase(join(tempDir(), "v8.db"), MIGRATIONS.slice(0, 8));
    const insert = (createdAt: string): void => {
      db.prepare(
        `INSERT INTO trap_requests (ts, visitor_id, method, path, status, user_agent, body_bytes,
           body_preview, delay_ms, created_at) VALUES ('t', NULL, 'GET', '/', 200, NULL, 0, '', 0, ?)`,
      ).run(createdAt);
    };
    insert("2026-12-18T00:00:00.000Z");
    expect(() => db.prepare("DELETE FROM trap_requests").run()).toThrow(/append-only/);
    expect(migrate(db, MIGRATIONS.slice(0, 9))).toEqual([9]);
    insert("2026-12-18T05:00:00.000Z");
    expect(() => db.prepare("UPDATE trap_requests SET path = '/x'").run()).toThrow(/append-only/);
    expect(
      db.prepare("DELETE FROM trap_requests WHERE created_at < ?").run("2026-12-18T01:00:00.000Z")
        .changes,
    ).toBe(1);
    expect(db.prepare("SELECT count(*) AS n FROM trap_requests").get()).toEqual({ n: 1 });
    db.close();
  });

  it("stores an action_id only once", () => {
    const { db } = testDb();
    const { incidentId, decisionId } = seedDecision(db);
    const action = {
      actionId: "nw-abc",
      decisionId,
      incidentId,
      kind: "slow_down" as const,
      target: "v-1",
      status: "starting" as const,
      expiresAtMs: 61_000,
    };
    expect(recordAction(db, action, 1_000).created).toBe(true);
    expect(recordAction(db, action, 2_000).created).toBe(false);
    expect(() =>
      db
        .prepare(
          "INSERT INTO actions (action_id, decision_id, incident_id, kind, target, status, created_at, updated_at) VALUES ('nw-abc', ?, ?, 'watch', 'v', 'recorded', 'n', 'n')",
        )
        .run(decisionId, incidentId),
    ).toThrow(/UNIQUE constraint failed: actions.action_id/);
    expect(listEvents(db, { type: "action_starting" })).toHaveLength(1);
    db.close();
  });

  it("refuses an action that points at a missing incident", () => {
    const { db } = testDb();
    expect(() =>
      db
        .prepare(
          "INSERT INTO actions (action_id, decision_id, incident_id, kind, target, status, created_at, updated_at) VALUES ('x', 99, 99, 'watch', 'v', 'recorded', 'n', 'n')",
        )
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    db.close();
  });

  it("commits all or nothing, also in nested transactions", () => {
    const { db } = testDb();
    expect(() =>
      inTransaction(db, () => {
        appendEvent(db, { type: "model_call" }, 1);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(listEvents(db)).toHaveLength(0);

    inTransaction(db, () => {
      appendEvent(db, { type: "model_call" }, 1);
      expect(() =>
        inTransaction(db, () => {
          appendEvent(db, { type: "model_call" }, 2);
          throw new Error("inner");
        }),
      ).toThrow("inner");
    });
    expect(listEvents(db).map((e) => e.createdAtMs)).toEqual([1]);
    db.close();
  });
});
