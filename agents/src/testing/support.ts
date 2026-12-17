/** Helpers for the agents' tests only (excluded from the build). */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel, type ScriptedModel } from "@future-agi/omega-core/testing";
import type { Analysis, Proposal, RequestLogLine, TrafficPattern } from "@night-watch/shared";
import { parseRequestLogLine } from "@night-watch/shared";
import { withThresholds, type ThresholdOverrides, type Thresholds } from "../config/thresholds.js";
import { openDatabase, type Db } from "../db/database.js";
import { upsertIncident, type Evidence } from "../db/incidents.js";
import type { IncidentSignals } from "../sentinel/signals.js";

const dirs: string[] = [];

export function tempDir(prefix = "nw-agents-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export function cleanTempDirs(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function testDb(): { db: Db; path: string } {
  const path = join(tempDir("nw-db-"), "night-watch.db");
  return { db: openDatabase(path), path };
}

const FIXTURES = join(import.meta.dirname, "..", "sentinel", "fixtures");

/** Request-log lines recorded from the demo shop and the traffic generator. */
export function fixtureLines(pattern: TrafficPattern): RequestLogLine[] {
  return readFileSync(join(FIXTURES, `${pattern}.jsonl`), "utf8")
    .trim()
    .split("\n")
    .map(parseRequestLogLine);
}

/** Appends lines to `dir/requests.jsonl` (or another file name). */
export function appendLog(
  dir: string,
  lines: readonly (RequestLogLine | string)[],
  file = "requests.jsonl",
): void {
  mkdirSync(dir, { recursive: true });
  const text = lines
    .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
    .join("\n");
  appendFileSync(join(dir, file), lines.length > 0 ? `${text}\n` : "");
}

let seq = 0;
/** One request-log line with sensible defaults. */
export function logLine(overrides: Partial<RequestLogLine> = {}): RequestLogLine {
  seq += 1;
  return {
    ts: "2026-12-18T02:00:00.000Z",
    seq,
    visitor_id: "v-test",
    address: "192.0.2.10",
    method: "GET",
    path: "/shops",
    status: 200,
    duration_ms: 5,
    req_bytes: 0,
    res_bytes: 100,
    user_agent_class: "browser",
    outcome: "ok",
    ...overrides,
  };
}

/** Thresholds for tests: windows long enough that recorded fixtures land in one window. */
export function testThresholds(overrides: ThresholdOverrides = {}): Thresholds {
  return withThresholds({
    ...overrides,
    sentinel: {
      windowMs: 30_000,
      closeAfterMs: 60_000,
      reanalyseAfterMs: 0,
      ...overrides.sentinel,
    },
    policy: { minDurationSeconds: 1, ...overrides.policy },
  });
}

export function signals(overrides: Partial<IncidentSignals> = {}): IncidentSignals {
  return {
    window_seconds: 10,
    requests: 100,
    limited: 0,
    rps: 10,
    errors: 0,
    error_ratio: 0,
    login_attempts: 0,
    failed_logins: 0,
    decoy_hits: 0,
    visitors: 1,
    journey_visitors: 0,
    browse_share: 0,
    top_visitor_share: 1,
    journey_stages: 1,
    path_mix: { browse: 100, account: 0, upload: 0, order: 0, decoy: 0, other: 0 },
    top_path: "/shops",
    top_path_share: 1,
    distinct_paths: 1,
    req_bytes: 0,
    res_bytes: 10_000,
    avg_duration_ms: 5,
    max_duration_ms: 9,
    user_agent: "script",
    ...overrides,
  };
}

/** Opens an incident directly, as Sentinel would. */
export function seedIncident(db: Db, overrides: Partial<Evidence> = {}): number {
  return upsertIncident(
    db,
    {
      subjectKind: "visitor",
      subject: `v-seed-${String((seq += 1))}`,
      address: "203.0.113.9",
      triggers: ["high_rate"],
      signals: signals(),
      visitorIds: [],
      summary: "One visitor: seeded.",
      seenMs: 1_000,
      ...overrides,
    },
    50,
    1_000,
  ).id;
}

export interface ScriptedAnswers {
  readonly analyse: (input: Record<string, unknown>) => Analysis | string;
  readonly propose: (input: Record<string, unknown>) => Proposal | string;
}

/**
 * A keyless function model playing both agents: it branches on the agent id and answers from the
 * incident JSON it was given. A string answer is sent as is (for invalid-output tests).
 */
export function scriptedAgents(
  answers: ScriptedAnswers,
  id = "scripted-night-watch",
): ScriptedModel {
  return functionModel({
    id,
    respond: (request) => {
      const last = request.messages.findLast((message) => message.role === "user");
      const text = typeof last?.content === "string" ? last.content : "{}";
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // A repair turn: the user message is the repair request, not the incident.
      }
      const answer =
        request.agent.id === "analyst" ? answers.analyse(input) : answers.propose(input);
      return { content: typeof answer === "string" ? answer : JSON.stringify(answer) };
    },
  });
}

/** The incident signals inside an Analyst or Commander input. */
export function inputSignals(input: Record<string, unknown>): IncidentSignals | undefined {
  return input.signals as IncidentSignals | undefined;
}
