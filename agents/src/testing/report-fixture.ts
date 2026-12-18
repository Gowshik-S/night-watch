/** A fixture night for the morning report's tests (test-only, excluded from the build). */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_NIGHT_RULES,
  TRAP_LOG_FILE,
  type Analysis,
  type CommanderAction,
  type TrapLogLine,
} from "@night-watch/shared";
import { recordAction, setActionStatus } from "../db/actions.js";
import { beginWorkflowRun, saveCheckpoint, setWorkflowStatus } from "../db/checkpoints.js";
import type { Db } from "../db/database.js";
import { listDecisions, recordDecision } from "../db/decisions.js";
import { rotateDecoyKey, setDecoyKeyPush } from "../db/decoy-keys.js";
import { appendEvent } from "../db/events.js";
import { ensureFix, updateFix } from "../fixer/store.js";
import { upsertIncident } from "../db/incidents.js";
import { insertWindows } from "../db/windows.js";
import { recordStartup } from "../lifecycle.js";
import { silentLogger } from "../log.js";
import { emptyCounts, type WindowRow } from "../sentinel/aggregate.js";
import { TrapReader } from "../sentinel/trap-reader.js";
import { seedIncident, signals, tempDir } from "./support.js";

/** The fixture's night rules: the default, 12:00 to 12:00 UTC. */
export const FIXTURE_RULES = DEFAULT_NIGHT_RULES;
export const FIXTURE_NIGHT = "2026-12-17";
/** 02:00 UTC on the morning after the fixture night started. */
export const T0 = Date.parse("2026-12-18T02:00:00.000Z");
export const MIN = 60_000;

/** The lease owner of the fixture's agents process number `pid`. */
export const owner = (pid: number) => ({ id: `fixture:${String(pid)}`, host: "fixture", pid });

/** Leaves the incident's workflow saved before its respond step, as a kill would. */
function stopBeforeRespond(db: Db, incidentId: number, atMs: number): void {
  beginWorkflowRun(db, incidentId, atMs);
  saveCheckpoint(
    db,
    incidentId,
    "fixture-run",
    {
      id: "cp",
      phase: "after_superstep",
      superstep: 2,
      createdAt: "",
      completedNodeIds: ["input", "analyse", "decide"],
      scheduledNodeIds: [],
      matchedEdgeIds: [],
      nextNodeIds: ["respond"],
      state: { input: { incident_id: incidentId } },
    },
    atMs,
  );
}

interface Spec {
  readonly subject: string;
  readonly kind?: "visitor" | "address";
  readonly address: string;
  readonly visitorIds?: readonly string[];
  readonly atMs: number;
  readonly topPath?: string;
}

export function incident(db: Db, spec: Spec): number {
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

export function decide(
  db: Db,
  incidentId: number,
  revision: number,
  analysis: Analysis,
  action: CommanderAction,
  seconds: number,
  atMs: number,
  notes = "",
  targets: readonly string[] = [],
): number {
  const source = notes.includes("rule-based") ? "rules" : "model";
  return recordDecision(
    db,
    {
      incidentId,
      targets,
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

export function limit(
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

export const attack = (type: Analysis["attack_type"]): Analysis => ({
  verdict: "attack",
  confidence: 0.9,
  attack_type: type,
  evidence: "Fixture evidence from 198.51.100.23 citing 150 requests.",
});

/**
 * One night: a bot flood slowed down, a student rush wrongly slowed for 40 s, a scanner trapped,
 * password guessing sent to Tirion, an unclear incident, a limit that failed, and a crash: the
 * agents were killed with the rush incident before its respond step and picked it up again there.
 */
export function buildFixtureNight(db: Db): void {
  recordStartup(db, owner(101), silentLogger, T0 - 60 * MIN);

  const flood = incident(db, { subject: "bot-1", address: "198.51.100.23", atMs: T0 });
  const d1 = decide(db, flood, 1, attack("flood"), "slow_down", 600, T0 + 5_000, "", ["bot-1"]);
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
  const d2 = decide(db, rush, 1, attack("flood"), "slow_down", 40, T0 + 20 * MIN, "", [
    "s-1",
    "s-2",
    "s-3",
  ]);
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

  stopBeforeRespond(db, rush, T0 + 21 * MIN);
  recordStartup(db, owner(102), silentLogger, T0 + 30 * MIN);
  // The shape the durable runner records when it picks a saved workflow up again.
  appendEvent(
    db,
    {
      type: "incident_resumed",
      incidentId: rush,
      data: {
        incident_id: rush,
        workflow: "incident",
        step: "respond",
        step_index: 3,
        total_steps: 4,
        journal_run_id: "fixture-journal",
      },
    },
    T0 + 30 * MIN,
  );
  setWorkflowStatus(db, rush, "finished", T0 + 30 * MIN);
  appendEvent(db, { type: "shop_restarted", data: { boot_id: "b2" } }, T0 + 31 * MIN);

  const scan = incident(db, {
    subject: "scan-9",
    address: "192.0.2.44",
    atMs: T0 + 40 * MIN,
    topPath: "/.env`<script>|",
  });
  const d3 = decide(db, scan, 1, attack("scan"), "trap", 900, T0 + 40 * MIN, "", ["scan-9"]);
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
  const d6 = decide(db, failed, 1, attack("flood"), "slow_down", 300, T0 + 90 * MIN, "", ["bot-2"]);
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

const DAY = 24 * 60 * MIN;

function fixFor(db: Db, incidentId: number, atMs: number): number {
  const decisionId = listDecisions(db, incidentId).at(-1)?.id;
  if (decisionId === undefined) throw new Error(`incident ${String(incidentId)} has no decision`);
  return ensureFix(
    db,
    {
      incidentId,
      decisionId,
      weakness: "password_guessing",
      endpoint: "/login",
      branch: `night-watch/fix-incident-${String(incidentId)}`,
      worktree: `../night-watch-fixes/incident-${String(incidentId)}`,
    },
    atMs,
  ).id;
}

/**
 * Phase 6 fixes through the Fixer's own store: incident 4's fix opened a pull request, incident 6's
 * was rejected by the Judge after a retry, and a fix from another night must be left out.
 */
export function seedRealFixes(db: Db): void {
  const pr = fixFor(db, 4, T0 + 61 * MIN);
  updateFix(db, pr, { status: "running", addTirionRun: true, addCostUsd: 1.25 }, T0 + 62 * MIN);
  updateFix(
    db,
    pr,
    { status: "pr_open", prUrl: "https://github.com/example/night-watch/pull/7" },
    T0 + 70 * MIN,
  );
  const rejected = fixFor(db, 6, T0 + 91 * MIN);
  updateFix(db, rejected, { addTirionRun: true, addCostUsd: 0.25 }, T0 + 92 * MIN);
  updateFix(
    db,
    rejected,
    { status: "rejected", failure: "blocks real students", addTirionRun: true, addCostUsd: 0.25 },
    T0 + 95 * MIN,
  );
  appendEvent(
    db,
    {
      type: "fix_failed",
      incidentId: 6,
      data: {
        fix_id: rejected,
        status: "rejected",
        reason: "blocks real students",
        stage: "judge",
      },
    },
    T0 + 95 * MIN,
  );
  const older = seedIncident(db, { subject: "old-1", seenMs: T0 - 2 * DAY });
  decide(db, older, 1, attack("password_guessing"), "request_fix", 0, T0 - 2 * DAY);
  updateFix(
    db,
    fixFor(db, older, T0 - 2 * DAY),
    { status: "failed", addTirionRun: true, addCostUsd: 9 },
    T0 - 2 * DAY,
  );
}

/** Phase 5 decoy keys: the first key, then a rotation after a decoy hit that never reached the shop. */
export function seedRealDecoyKeys(db: Db): void {
  const issued = rotateDecoyKey(
    db,
    { actionId: "nw-decoy-issue", incidentId: null, key: `nwdecoy_${"a".repeat(32)}` },
    T0 - 59 * MIN,
  ).record;
  setDecoyKeyPush(db, issued, "done", T0 - 59 * MIN);
  const rotated = rotateDecoyKey(
    db,
    { actionId: "nw-decoy-3", incidentId: 3, key: `nwdecoy_${"b".repeat(32)}` },
    T0 + 41 * MIN,
  ).record;
  setDecoyKeyPush(db, rotated, "failed", T0 + 41 * MIN, "connection refused");
}

/** One line of the trap app's `trap.jsonl` (without its write order). */
export function trapLine(atMs: number, path: string): Omit<TrapLogLine, "seq"> {
  return {
    ts: new Date(atMs).toISOString(),
    visitor_id: "scan-9",
    method: "GET",
    path,
    status: 200,
    headers: { "user-agent": "fixture-scanner" },
    body_bytes: 0,
    body_preview: "",
    delay_ms: 1500,
  };
}

/** Writes a `trap.jsonl` and copies it into `trap_requests` the way the agents do. */
export function pollTrapLog(db: Db, lines: readonly Omit<TrapLogLine, "seq">[]): void {
  const dir = tempDir("nw-trap-");
  const text = lines.map((line, seq) => JSON.stringify({ ...line, seq })).join("\n");
  writeFileSync(join(dir, TRAP_LOG_FILE), `${text}\n`);
  new TrapReader(db, { logDir: dir, now: () => T0 + 100 * MIN }).poll();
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
