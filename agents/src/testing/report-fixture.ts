/** A fixture night for the morning report's tests (test-only, excluded from the build). */
import type { Analysis, CommanderAction } from "@night-watch/shared";
import { recordAction, setActionStatus } from "../db/actions.js";
import type { Db } from "../db/database.js";
import { recordDecision } from "../db/decisions.js";
import { appendEvent } from "../db/events.js";
import { upsertIncident } from "../db/incidents.js";
import { insertWindows } from "../db/windows.js";
import { emptyCounts, type WindowRow } from "../sentinel/aggregate.js";
import { signals } from "./support.js";

export const FIXTURE_NIGHT = "2026-12-17";
/** 02:00 UTC on the morning after the fixture night started. */
export const T0 = Date.parse("2026-12-18T02:00:00.000Z");
export const MIN = 60_000;

interface Spec {
  readonly subject: string;
  readonly kind?: "visitor" | "address";
  readonly address: string;
  readonly visitorIds?: readonly string[];
  readonly atMs: number;
  readonly topPath?: string;
}

function incident(db: Db, spec: Spec): number {
  return upsertIncident(
    db,
    {
      subjectKind: spec.kind ?? "visitor",
      subject: spec.subject,
      address: spec.address,
      triggers: ["high_rate"],
      signals: signals({ top_path: spec.topPath ?? "/shops" }),
      visitorIds: spec.visitorIds ?? [spec.subject],
      summary: "fixture",
      seenMs: spec.atMs,
    },
    50,
    spec.atMs,
  ).id;
}

function decide(
  db: Db,
  incidentId: number,
  revision: number,
  analysis: Analysis,
  action: CommanderAction,
  seconds: number,
  atMs: number,
  notes = "",
): number {
  const source = notes.includes("rule-based") ? "rules" : "model";
  return recordDecision(
    db,
    {
      incidentId,
      incidentRevision: revision,
      analysis,
      analysisSource: source,
      proposal: { action, duration_seconds: seconds, reason: "fixture" },
      proposalSource: "model",
      finalAction: action,
      finalDurationSeconds: seconds,
      policyRules: [],
      reason: `${action} for the fixture`,
      notes,
    },
    atMs,
  ).decision.id;
}

function limit(
  db: Db,
  ids: { incidentId: number; decisionId: number },
  kind: CommanderAction,
  target: string,
  atMs: number,
  seconds: number,
  outcome: "expired" | "done" | "failed",
): void {
  const actionId = `nw-fixture-${String(ids.incidentId)}-${target}-${String(ids.decisionId)}`;
  recordAction(
    db,
    { actionId, ...ids, kind, target, status: "starting", expiresAtMs: atMs + seconds * 1000 },
    atMs,
  );
  if (outcome === "failed") {
    setActionStatus(db, actionId, "failed", atMs, {
      error: "internal limits API is not configured",
    });
    return;
  }
  setActionStatus(db, actionId, "done", atMs);
  if (outcome === "expired") setActionStatus(db, actionId, "expired", atMs + seconds * 1000);
}

function visitorWindow(
  subject: string,
  address: string,
  atMs: number,
  counts: Partial<WindowRow>,
): WindowRow {
  return {
    windowStartMs: atMs,
    windowMs: 10_000,
    subjectKind: "visitor",
    subject,
    address,
    ...emptyCounts(),
    ...counts,
  };
}

const attack = (type: Analysis["attack_type"]): Analysis => ({
  verdict: "attack",
  confidence: 0.9,
  attack_type: type,
  evidence: "Fixture evidence from 198.51.100.23 citing 150 requests.",
});

/**
 * One night: a bot flood slowed down, a student rush wrongly slowed for 40 s, a scanner trapped,
 * password guessing sent to Tirion, an unclear incident, a limit that failed, and a restart.
 */
export function buildFixtureNight(db: Db): void {
  appendEvent(db, { type: "night_started", data: { night_id: FIXTURE_NIGHT } }, T0 - 60 * MIN);

  const flood = incident(db, { subject: "bot-1", address: "198.51.100.23", atMs: T0 });
  const d1 = decide(db, flood, 1, attack("flood"), "slow_down", 600, T0 + 5_000);
  limit(
    db,
    { incidentId: flood, decisionId: d1 },
    "slow_down",
    "bot-1",
    T0 + 10_000,
    600,
    "expired",
  );
  appendEvent(
    db,
    { type: "model_call", incidentId: flood, data: { agent: "analyst", units: 2 } },
    T0 + 1_000,
  );

  const rush = incident(db, {
    subject: "203.0.113.7",
    kind: "address",
    address: "203.0.113.7",
    visitorIds: ["s-1", "s-2", "s-3", "s-4", "s-5"],
    atMs: T0 + 20 * MIN,
  });
  const d2 = decide(db, rush, 1, attack("flood"), "slow_down", 40, T0 + 20 * MIN);
  for (const s of ["s-1", "s-2", "s-3"])
    limit(db, { incidentId: rush, decisionId: d2 }, "slow_down", s, T0 + 20 * MIN, 40, "expired");
  decide(
    db,
    rush,
    2,
    {
      verdict: "real_rush",
      confidence: 0.8,
      attack_type: null,
      evidence: "Many students on normal journeys.",
    },
    "watch",
    0,
    T0 + 21 * MIN,
  );

  appendEvent(db, { type: "night_started", data: { night_id: FIXTURE_NIGHT } }, T0 + 30 * MIN);
  appendEvent(db, { type: "shop_restarted", data: { boot_id: "b2" } }, T0 + 31 * MIN);

  const scan = incident(db, {
    subject: "scan-9",
    address: "192.0.2.44",
    atMs: T0 + 40 * MIN,
    topPath: "/.env`<script>|",
  });
  const d3 = decide(db, scan, 1, attack("scan"), "trap", 900, T0 + 40 * MIN);
  limit(db, { incidentId: scan, decisionId: d3 }, "trap", "scan-9", T0 + 40 * MIN, 900, "done");

  const guess = incident(db, { subject: "pw-1", address: "198.51.100.80", atMs: T0 + 60 * MIN });
  decide(
    db,
    guess,
    1,
    attack("password_guessing"),
    "request_fix",
    0,
    T0 + 60 * MIN,
    "analyst: per-hour model call cap of 200 reached; used the rule-based answer",
  );

  const odd = incident(db, { subject: "odd-1", address: "192.0.2.99", atMs: T0 + 80 * MIN });
  decide(
    db,
    odd,
    1,
    { verdict: "unclear", confidence: 0.5, attack_type: null, evidence: "Not clear." },
    "watch",
    0,
    T0 + 80 * MIN,
  );

  const failed = incident(db, { subject: "bot-2", address: "198.51.100.24", atMs: T0 + 90 * MIN });
  const d6 = decide(db, failed, 1, attack("flood"), "slow_down", 300, T0 + 90 * MIN);
  limit(
    db,
    { incidentId: failed, decisionId: d6 },
    "slow_down",
    "bot-2",
    T0 + 90 * MIN,
    300,
    "failed",
  );

  insertWindows(
    db,
    [
      visitorWindow("bot-1", "198.51.100.23", T0, {
        requests: 100,
        limited: 400,
        durationMs: 500,
        resBytes: 100_000,
        pathCounts: { "/shops": 100 },
      }),
      visitorWindow("s-1", "203.0.113.7", T0 + 20 * MIN, {
        requests: 10,
        durationMs: 200,
        resBytes: 20_000,
        pathCounts: { "/shops": 4, "/upload": 6 },
      }),
    ],
    T0,
  );
}

/** Ground truth for the fixture night, as the traffic script writes it. */
export function fixtureTruth(): string {
  const wave = (
    id: string,
    pattern: string,
    expected: string,
    address: string,
    visitors: readonly string[],
    fromMin: number,
    toMin: number | undefined,
  ): string[] => {
    const base = {
      run_id: "run-1",
      wave_id: id,
      pattern,
      started_at: new Date(T0 + fromMin * MIN).toISOString(),
      address,
      expected_verdict: expected,
    };
    const lines = [JSON.stringify({ event: "started", ...base })];
    if (toMin !== undefined)
      lines.push(
        JSON.stringify({
          event: "ended",
          ...base,
          ended_at: new Date(T0 + toMin * MIN).toISOString(),
          visitor_ids: visitors,
          sent: 100,
          failed: 0,
        }),
      );
    return lines;
  };
  return [
    ...wave("w-flood", "bot-flood", "attack", "net-a", ["bot-1"], -1, 15),
    ...wave(
      "w-rush",
      "student-rush",
      "real_rush",
      "203.0.113.7",
      ["s-1", "s-2", "s-3", "s-4", "s-5"],
      19,
      30,
    ),
    ...wave("w-scan", "scanner", "attack", "net-b", ["scan-9"], 39, 45),
    ...wave("w-pw", "password-guessing", "attack", "net-c", ["pw-1"], 59, 65),
    ...wave("w-odd", "bot-flood", "attack", "net-d", ["odd-1"], 79, 85),
    ...wave("w-bot2", "bot-flood", "attack", "net-e", ["bot-2"], 89, 95),
    ...wave("w-ghost", "bot-flood", "attack", "net-f", ["ghost-1"], 100, 110),
    "not json",
  ].join("\n");
}
