import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../db/database.js";
import { rotateDecoyKey } from "../db/decoy-keys.js";
import { appendEvent } from "../db/events.js";
import {
  attack,
  decide,
  FIXTURE_NIGHT,
  FIXTURE_RULES,
  incident,
  limit,
  MIN,
  T0,
} from "../testing/report-fixture.js";
import { cleanTempDirs, testDb } from "../testing/support.js";
import { findMistakes } from "./mistakes.js";
import { nightWindow } from "./night.js";
import { readNightRecords } from "./records.js";
import { buildNightSummary } from "./summary.js";
import { parseTruth, type TruthData } from "./truth.js";

afterEach(cleanTempDirs);

const NOW = T0 + 6 * 60 * MIN;
const unclear = {
  verdict: "unclear" as const,
  confidence: 0.5,
  attack_type: null,
  evidence: "Not clear.",
};

interface WaveSpec {
  readonly id: string;
  readonly pattern: string;
  readonly expected: string;
  readonly address: string;
  readonly visitors: readonly string[];
  readonly fromMin: number;
  /** Undefined: the wave never wrote its `ended` line. */
  readonly toMin?: number;
}

function truth(waves: readonly WaveSpec[]): TruthData {
  const lines = waves.flatMap((w) => {
    const base = {
      run_id: "run-t",
      wave_id: w.id,
      pattern: w.pattern,
      started_at: new Date(T0 + w.fromMin * MIN).toISOString(),
      address: w.address,
      expected_verdict: w.expected,
    };
    const started = JSON.stringify({ event: "started", ...base });
    if (w.toMin === undefined) return [started];
    const ended = JSON.stringify({
      event: "ended",
      ...base,
      ended_at: new Date(T0 + w.toMin * MIN).toISOString(),
      visitor_ids: w.visitors,
      sent: 10,
      failed: 0,
    });
    return [started, ended];
  });
  return parseTruth(lines.join("\n"));
}

const mistakes = (db: Db, t: TruthData) =>
  findMistakes(readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)), t, NOW).items;

const STUDENTS: WaveSpec = {
  id: "w-students",
  pattern: "student-rush",
  expected: "real_rush",
  address: "203.0.113.7",
  visitors: ["s-1", "s-2", "s-3"],
  fromMin: 0,
  toMin: 10,
};
const BOTS: WaveSpec = {
  id: "w-bots",
  pattern: "bot-flood",
  expected: "attack",
  address: "203.0.113.7",
  visitors: ["b-1", "b-2"],
  fromMin: 0,
  toMin: 10,
};

describe("scoring incidents against the truth", () => {
  it("counts each real visitor once, however many limits they got", () => {
    const { db } = testDb();
    const id = incident(db, { subject: "s-1", address: "203.0.113.7", atMs: T0 });
    for (const revision of [1, 2]) {
      const d = decide(db, id, revision, attack("flood"), "slow_down", 60, T0 + revision * 1000);
      limit(db, { incidentId: id, decisionId: d }, "slow_down", "s-1", T0, 60, "expired");
    }
    const fp = mistakes(db, truth([STUDENTS])).filter((m) => m.kind === "false_positive");
    expect(fp).toMatchObject([{ incident_id: id, visitors: 1 }]);
    expect(fp[0]?.text).toContain("I slowed down 1 real visitor(s)");
  });

  it("still reports the attack let through when only students next to it were slowed", () => {
    const { db } = testDb();
    const id = incident(db, {
      subject: "203.0.113.7",
      kind: "address",
      address: "203.0.113.7",
      visitorIds: ["s-1", "b-1"],
      atMs: T0,
    });
    const d = decide(db, id, 1, attack("flood"), "slow_down", 60, T0);
    limit(db, { incidentId: id, decisionId: d }, "slow_down", "s-1", T0, 60, "expired");
    const items = mistakes(db, truth([STUDENTS, BOTS]));
    expect(items.map((m) => m.kind)).toEqual(["false_positive", "false_negative"]);
    expect(items[1]?.text).toBe(
      `I let an attack through in incident #${String(id)} (bot-flood): I chose slow_down, but only limited visitors who weren't part of it.`,
    );
  });

  it("scores false negatives per wave: an attack another incident stopped is not one", () => {
    const { db } = testDb();
    const watched = incident(db, { subject: "b-1", address: "198.51.100.1", atMs: T0 });
    decide(db, watched, 1, unclear, "watch", 0, T0);
    const stopped = incident(db, { subject: "b-2", address: "198.51.100.2", atMs: T0 + 1000 });
    const d = decide(db, stopped, 1, attack("flood"), "slow_down", 60, T0 + 1000);
    limit(db, { incidentId: stopped, decisionId: d }, "slow_down", "b-2", T0, 60, "expired");
    const bots = { ...BOTS, address: "net-a" };
    expect(mistakes(db, truth([bots])).filter((m) => m.kind === "false_negative")).toEqual([]);
    // Two incidents that both watched the same wave give one false negative, not two.
    const { db: other } = testDb();
    for (const [n, subject] of ["b-1", "b-2"].entries()) {
      const id = incident(other, { subject, address: "198.51.100.9", atMs: T0 + n * 1000 });
      decide(other, id, 1, unclear, "watch", 0, T0 + n * 1000);
    }
    const missed = mistakes(other, truth([bots])).filter((m) => m.kind === "false_negative");
    expect(missed).toHaveLength(1);
    expect(missed[0]?.text).toContain("verdict unclear, action watch");
  });

  it("matches by address alone, including an unfinished wave with no visitor list", () => {
    const { db } = testDb();
    const id = incident(db, { subject: "x-1", address: "192.0.2.50", atMs: T0 });
    const d = decide(db, id, 1, attack("scan"), "trap", 60, T0);
    limit(db, { incidentId: id, decisionId: d }, "trap", "x-1", T0, 60, "done");
    const open: WaveSpec = {
      id: "w-open",
      pattern: "scanner",
      expected: "attack",
      address: "192.0.2.50",
      visitors: [],
      fromMin: -1,
    };
    expect(mistakes(db, truth([open]))).toEqual([]);
    const { db: other } = testDb();
    const watched = incident(other, { subject: "x-2", address: "192.0.2.50", atMs: T0 });
    decide(other, watched, 1, unclear, "watch", 0, T0);
    expect(mistakes(other, truth([open])).map((m) => m.kind)).toEqual([
      "false_negative",
      "unclear",
    ]);
  });

  it("counts limits on visitors no wave names as real when only a real wave was there", () => {
    const { db } = testDb();
    const id = incident(db, { subject: "z-1", address: "203.0.113.7", atMs: T0 });
    const d = decide(db, id, 1, attack("flood"), "slow_down", 30, T0);
    limit(db, { incidentId: id, decisionId: d }, "slow_down", "z-1", T0, 30, "expired");
    expect(mistakes(db, truth([STUDENTS]))[0]).toMatchObject({
      kind: "false_positive",
      visitors: 1,
      seconds: 30,
    });
  });

  it("names an incident with no decision yet that saw an attack", () => {
    const { db } = testDb();
    incident(db, { subject: "b-1", address: "198.51.100.1", atMs: T0 });
    expect(mistakes(db, truth([{ ...BOTS, address: "net-a" }]))[0]?.text).toContain(
      "no decision yet",
    );
  });
});

describe("keeping other nights out", () => {
  it("leaves out another night's waves, limits and decoy keys", () => {
    const { db } = testDb();
    const id = incident(db, {
      subject: "b-1",
      address: "198.51.100.1",
      atMs: T0 - 2 * 24 * 60 * MIN,
    });
    const old = decide(db, id, 1, attack("flood"), "slow_down", 60, T0 - 2 * 24 * 60 * MIN);
    limit(
      db,
      { incidentId: id, decisionId: old },
      "slow_down",
      "b-1",
      T0 - 2 * 24 * 60 * MIN,
      60,
      "expired",
    );
    rotateDecoyKey(
      db,
      { actionId: "nw-old-key", incidentId: null, key: `nwdecoy_${"c".repeat(32)}` },
      T0 - 2 * 24 * 60 * MIN,
    );
    // The old incident is touched tonight, so it is in tonight's records, but its old limit isn't.
    appendEvent(db, { type: "incident_updated", incidentId: id, data: {} }, T0);
    const records = readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES));
    expect(records.incidents.map((i) => i.id)).toEqual([id]);
    expect(records.actions).toEqual([]);
    expect(records.decoyKeys).toEqual([]);
    const oldWave: WaveSpec = {
      ...BOTS,
      address: "net-a",
      fromMin: -2 * 24 * 60,
      toMin: -2 * 24 * 60 + 5,
    };
    const s = buildNightSummary(records, truth([oldWave]), NOW);
    expect(s.truth).toEqual({ available: true, waves: 0 });
    expect(s.mistakes.items.filter((m) => m.kind === "missed_wave")).toEqual([]);
  });

  it("leaves the Reporter's own model calls out of the night's cost, and says so", () => {
    const { db } = testDb();
    appendEvent(db, { type: "model_call", data: { agent: "analyst", units: 2 } }, T0);
    appendEvent(
      db,
      { type: "model_call", data: { agent: "reporter", units: 2, night_id: FIXTURE_NIGHT } },
      T0 + MIN,
    );
    const s = buildNightSummary(
      readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)),
      undefined,
      NOW,
    );
    expect(s.costs.model_calls).toBe(2);
    expect(s.costs.model_calls_by_agent).toEqual({ analyst: 2 });
  });
});
