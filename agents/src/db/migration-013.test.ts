import { afterEach, describe, expect, it } from "vitest";
import { cleanTempDirs, seedIncidentRow, tempDir } from "../testing/support.js";
import { openDatabase } from "./database.js";
import { listDecisions, recordDecision, type NewDecision } from "./decisions.js";
import { requireIncident } from "./incidents.js";
import { MIGRATIONS } from "./migrations.js";

afterEach(cleanTempDirs);

const decision = (incidentId: number, revision: number): NewDecision => ({
  incidentId,
  incidentRevision: revision,
  analysis: { verdict: "attack", confidence: 0.75, attack_type: "flood", evidence: "x" },
  analysisSource: "rules",
  proposal: { action: "slow_down", duration_seconds: 60, reason: "x" },
  proposalSource: "rules",
  finalAction: "slow_down",
  finalDurationSeconds: 60,
  policyRules: [],
  reason: "x",
  notes: "",
  targets: ["v-old"],
});

describe("migration 13", () => {
  it("keeps every decision, allows the rules floor source and adds the decided snapshot", () => {
    const path = `${tempDir("nw-mig13-")}/night-watch.db`;
    const old = openDatabase(
      path,
      MIGRATIONS.filter((m) => m.version < 13),
    );
    const incidentId = seedIncidentRow(old);
    const first = recordDecision(old, decision(incidentId, 1), 1_000).decision;
    old
      .prepare(
        `INSERT INTO actions (action_id, decision_id, incident_id, kind, target, status, created_at, updated_at)
         VALUES ('a-1', ?, ?, 'slow_down', 'v-old', 'done', 'x', 'x')`,
      )
      .run(first.id, incidentId);
    expect(() =>
      recordDecision(old, { ...decision(incidentId, 2), analysisSource: "model+rules_floor" }, 2),
    ).toThrow(/CHECK/);
    old.close();

    const db = openDatabase(path);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(requireIncident(db, incidentId)).toMatchObject({
      decidedSnapshot: null,
      escalationDecidedMs: null,
    });
    recordDecision(db, { ...decision(incidentId, 2), analysisSource: "model+rules_floor" }, 3);
    expect(listDecisions(db, incidentId).map((d) => [d.id, d.analysisSource])).toEqual([
      [first.id, "rules"],
      [first.id + 1, "model+rules_floor"],
    ]);
    expect(() =>
      db.prepare("UPDATE incidents SET decided_snapshot = 'not json' WHERE id = ?").run(incidentId),
    ).toThrow(/CHECK/);
    db.close();
  });
});
