/** Helpers for the agents' tests only (excluded from the build). */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel, type ScriptedModel } from "@future-agi/omega-core/testing";
import type {
  ActionStateResponse,
  Analysis,
  Limit,
  LimitListResponse,
  LimitRequest,
  Proposal,
  RequestLogLine,
  TrafficPattern,
} from "@night-watch/shared";
import { requestLogLineSchema, segmentName } from "@night-watch/shared";
import { withThresholds, type ThresholdOverrides, type Thresholds } from "../config/thresholds.js";
import { openDatabase, type Db } from "../db/database.js";
import { upsertIncident, type Evidence } from "../db/incidents.js";
import { readUntrustedData } from "../models/untrusted.js";
import type { LimitsClient, PutOutcome } from "../responder/limits-client.js";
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

/** The boot ID test lines carry unless a test sets one. */
export const TEST_BOOT = "0f0f0f0f0f0f0f0f";
/** The first segment of the test boot: where `appendLog` writes by default. */
export const TEST_SEGMENT = segmentName(TEST_BOOT, 0);

/**
 * Request-log lines recorded from the demo shop and the traffic generator. The recordings predate
 * `boot_id`, so lines without one get `bootId`.
 */
export function fixtureLines(pattern: TrafficPattern, bootId = TEST_BOOT): RequestLogLine[] {
  return readFileSync(join(FIXTURES, `${pattern}.jsonl`), "utf8")
    .trim()
    .split("\n")
    .map((text) => requestLogLineSchema.parse({ boot_id: bootId, ...JSON.parse(text) }));
}

/** Appends lines to a segment in `dir` (the test boot's first segment unless `file` is given). */
export function appendLog(
  dir: string,
  lines: readonly (RequestLogLine | string)[],
  file = TEST_SEGMENT,
): void {
  mkdirSync(dir, { recursive: true });
  const text = lines
    .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
    .join("\n");
  appendFileSync(join(dir, file), lines.length > 0 ? `${text}\n` : "");
}

/** Starts far above the recorded fixtures' seq numbers, so test lines are never duplicates of them. */
let seq = 1_000_000;
/** One request-log line with sensible defaults (a fresh seq each time). */
export function logLine(overrides: Partial<RequestLogLine> = {}): RequestLogLine {
  seq += 1;
  return {
    ts: "2026-12-18T02:00:00.000Z",
    boot_id: TEST_BOOT,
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
    decoy_key_uses: 0,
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

/**
 * Opens an incident with plain SQL and only the columns every schema version since phase 5 has, for
 * migration tests on an older database (the current `upsertIncident` reads newer columns).
 */
export function seedIncidentRow(db: Db, subject = "v-old"): number {
  const result = db
    .prepare(
      `INSERT INTO incidents (subject_kind, subject, address, status, revision, triggers, signals,
         visitor_ids, visitor_profiles, evidence, first_seen_ms, last_seen_ms, opened_at, updated_at)
       VALUES ('visitor', ?, '203.0.113.9', 'open', 1, '["high_rate"]', ?, '[]', '[]', 'x', 1000,
         1000, 'x', 'x')`,
    )
    .run(subject, JSON.stringify(signals()));
  return Number(result.lastInsertRowid);
}

export interface ScriptedAnswers {
  readonly analyse: (input: Record<string, unknown>) => Analysis | string;
  readonly propose: (input: Record<string, unknown>) => Proposal | string;
}

/**
 * A keyless function model playing both agents: it branches on the agent id and answers from the
 * incident JSON inside the data block it was given. A string answer is sent as is (for
 * invalid-output tests).
 */
export function scriptedAgents(
  answers: ScriptedAnswers,
  id = "scripted-night-watch",
): ScriptedModel {
  return functionModel({
    id,
    respond: (request) => {
      const last = request.messages.findLast((message) => message.role === "user");
      const text = typeof last?.content === "string" ? last.content : "";
      // A repair turn has no data block: the user message is the repair request, not the incident.
      const input = readUntrustedData(text) ?? {};
      const answer =
        request.agent.id === "analyst" ? answers.analyse(input) : answers.propose(input);
      return { content: typeof answer === "string" ? answer : JSON.stringify(answer) };
    },
  });
}

/**
 * An in-memory demo-shop limits API: one limit per visitor, idempotent by action_id. `down` makes
 * every call fail like an unreachable shop.
 */
export class MemoryShop implements LimitsClient {
  readonly limits = new Map<string, Limit>();
  readonly puts: LimitRequest[] = [];
  down = false;
  bootId = "0000000000000000";

  put(visitorId: string, request: LimitRequest): Promise<PutOutcome> {
    this.puts.push(request);
    if (this.down) return Promise.reject(new Error("connect ECONNREFUSED"));
    const known = [...this.limits.values()].some((l) => l.action_id === request.action_id);
    this.limits.set(visitorId, {
      visitor_id: visitorId,
      created_at: new Date(0).toISOString(),
      ...request,
    });
    return Promise.resolve({ status: known ? "unchanged" : "applied", state: "active" });
  }

  list(): Promise<LimitListResponse> {
    if (this.down) return Promise.reject(new Error("connect ECONNREFUSED"));
    return Promise.resolve({ boot_id: this.bootId, limits: [...this.limits.values()] });
  }

  byAction(actionId: string): Promise<ActionStateResponse> {
    if (this.down) return Promise.reject(new Error("connect ECONNREFUSED"));
    const limit = [...this.limits.values()].find((l) => l.action_id === actionId) ?? null;
    return Promise.resolve({
      boot_id: this.bootId,
      action_id: actionId,
      state: limit === null ? "unknown" : "active",
      applied: false,
      limit,
    });
  }
}

/** The incident signals inside an Analyst or Commander input. */
export function inputSignals(input: Record<string, unknown>): IncidentSignals | undefined {
  return input.signals as IncidentSignals | undefined;
}
