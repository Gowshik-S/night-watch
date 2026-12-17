import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseRequestLogLine,
  trafficTruthLineSchema,
  type TrafficTruthLine,
} from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { RateLimiter, RequestBudget, Semaphore } from "./limiter.js";
import type { TrafficOptions } from "./options.js";
import type { PlannedRequest, VisitorPlan, WavePlan } from "./patterns.js";
import { planRun, runTraffic, waveId } from "./run.js";
import { buildInit, runWave, stopReason, type FetchLike, type RunContext } from "./runner.js";
import { planSchedule, scheduleTimings } from "./schedule.js";
import { createRng } from "./rng.js";
import { TRUTH_FILE, appendTruth } from "./truth.js";

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function recordingFetch(status = 200): { calls: Call[]; fetch: FetchLike } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url: url.href, init });
      return Promise.resolve(new Response("{}", { status }));
    },
  };
}

function context(fetch: FetchLike, overrides: Partial<RunContext> = {}): RunContext {
  return {
    target: new URL("http://127.0.0.1:3000"),
    fetch,
    limiter: new RateLimiter(1000),
    concurrency: new Semaphore(4),
    budget: new RequestBudget(1000),
    signal: new AbortController().signal,
    ...overrides,
  };
}

const visitor = (requests: PlannedRequest[], id = "v-1"): VisitorPlan => ({
  visitorId: id,
  address: "203.0.113.5",
  userAgent: "curl/8.5.0",
  startMs: 0,
  requests,
});

const get = (path: string, delayMs = 0): PlannedRequest => ({ method: "GET", path, delayMs });
const wave = (visitors: VisitorPlan[]): WavePlan => ({
  pattern: "bot-flood",
  address: "203.0.113.5",
  visitors,
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nw-traffic-"));
  dirs.push(dir);
  return dir;
}

describe("buildInit", () => {
  it("sets the demo headers and JSON or PDF bodies", () => {
    const signal = new AbortController().signal;
    const plain = buildInit(visitor([]), get("/shops"), signal);
    expect(plain).toMatchObject({
      method: "GET",
      headers: {
        "x-visitor-id": "v-1",
        "x-address-group": "203.0.113.5",
        "user-agent": "curl/8.5.0",
      },
    });
    expect(plain.body).toBeUndefined();
    const json = buildInit(
      visitor([]),
      { method: "POST", path: "/orders", delayMs: 0, json: { a: 1 } },
      signal,
    );
    expect(json.body).toBe('{"a":1}');
    expect(json.headers).toMatchObject({ "content-type": "application/json" });
    const pdf = buildInit(
      visitor([]),
      { method: "POST", path: "/upload", delayMs: 0, pdf: { pages: 2, bytes: 4096 } },
      signal,
    );
    expect(pdf.headers).toMatchObject({ "content-type": "application/pdf" });
    expect(Buffer.isBuffer(pdf.body) && pdf.body.subarray(0, 5).toString()).toBe("%PDF-");
  });
});

describe("runWave", () => {
  it("sends every request, counts statuses and builds the truth line", async () => {
    const { calls, fetch } = recordingFetch(404);
    const result = await runWave(
      "wave-1",
      wave([visitor([get("/a"), get("/b")]), visitor([get("/c")], "v-2")]),
      5_000,
      context(fetch),
    );
    expect(calls.map((c) => c.url).sort()).toEqual([
      "http://127.0.0.1:3000/a",
      "http://127.0.0.1:3000/b",
      "http://127.0.0.1:3000/c",
    ]);
    expect(result).toMatchObject({
      sent: 3,
      failed: 0,
      statuses: { "404": 3 },
      stopped: "completed",
    });
    expect(trafficTruthLineSchema.parse(result.truth)).toMatchObject({
      wave_id: "wave-1",
      pattern: "bot-flood",
      visitor_ids: ["v-1", "v-2"],
      address: "203.0.113.5",
      expected_verdict: "attack",
    });
  });

  it("counts requests that fail without a response", async () => {
    const result = await runWave(
      "w",
      wave([visitor([get("/a")])]),
      5_000,
      context(() => Promise.reject(new Error("refused"))),
    );
    expect(result).toMatchObject({ sent: 0, failed: 1, stopped: "completed" });
  });

  it("stops at the request budget", async () => {
    const { calls, fetch } = recordingFetch();
    const result = await runWave(
      "w",
      wave([visitor([get("/a"), get("/b"), get("/c")])]),
      5_000,
      context(fetch, { budget: new RequestBudget(2) }),
    );
    expect(calls).toHaveLength(2);
    expect(result.stopped).toBe("budget");
  });

  it("stops at the wave deadline", async () => {
    const { calls, fetch } = recordingFetch();
    const result = await runWave(
      "w",
      wave([visitor([get("/a"), get("/b", 5_000)])]),
      50,
      context(fetch),
    );
    expect(calls).toHaveLength(1);
    expect(result.stopped).toBe("deadline");
  });

  it("stops when the run is aborted, even before it starts", async () => {
    const stop = new AbortController();
    stop.abort();
    const { calls, fetch } = recordingFetch();
    const result = await runWave(
      "w",
      wave([visitor([get("/a")])]),
      5_000,
      context(fetch, { signal: stop.signal }),
    );
    expect(calls).toHaveLength(0);
    expect(result.stopped).toBe("aborted");
  });

  it("names stop reasons by priority", () => {
    expect(stopReason(true, true, true)).toBe("aborted");
    expect(stopReason(false, true, true)).toBe("budget");
    expect(stopReason(false, false, true)).toBe("deadline");
    expect(stopReason(false, false, false)).toBe("completed");
  });
});

describe("schedule", () => {
  it("fills the total time with non-overlapping waves and gaps", () => {
    const totalMs = 6 * 60 * 60 * 1000;
    const waves = planSchedule(createRng(11), totalMs, 3);
    expect(waves.length).toBeGreaterThan(20);
    expect(new Set(waves.map((w) => w.pattern)).size).toBe(5);
    let end = 0;
    for (const w of waves) {
      expect(w.startMs).toBeGreaterThanOrEqual(end);
      expect(w.durationMs).toBeGreaterThanOrEqual(30_000);
      expect(w.durationMs).toBeLessThanOrEqual(300_000);
      expect(w.intensity).toBeGreaterThanOrEqual(1);
      expect(w.intensity).toBeLessThanOrEqual(10);
      end = w.startMs + w.durationMs;
    }
    expect(end).toBeLessThanOrEqual(totalMs);
    expect(planSchedule(createRng(11), totalMs, 3)).toEqual(waves);
  });

  it("shrinks wave lengths and gaps for short runs", () => {
    expect(scheduleTimings(400)).toEqual({
      minWaveMs: 100,
      maxWaveMs: 200,
      minGapMs: 20,
      maxGapMs: 50,
    });
    expect(scheduleTimings(1)).toMatchObject({ minWaveMs: 1, maxWaveMs: 1 });
  });
});

describe("truth file", () => {
  it("appends valid lines and refuses invalid ones", () => {
    const dir = join(tempDir(), "logs");
    const line: TrafficTruthLine = {
      wave_id: "wave-1",
      pattern: "quiet",
      started_at: "2026-01-01T00:00:00.000Z",
      ended_at: "2026-01-01T00:01:00.000Z",
      visitor_ids: ["v-1"],
      address: "mixed",
      expected_verdict: "normal",
    };
    appendTruth(dir, line);
    appendTruth(dir, { ...line, wave_id: "wave-2" });
    const lines = readFileSync(join(dir, TRUTH_FILE), "utf8").trim().split("\n");
    expect(lines.map((l) => trafficTruthLineSchema.parse(JSON.parse(l)).wave_id)).toEqual([
      "wave-1",
      "wave-2",
    ]);
    expect(() => {
      appendTruth(dir, { ...line, visitor_ids: [] });
    }).toThrow();
  });
});

describe("runTraffic", () => {
  const base = (logDir: string): TrafficOptions => ({
    target: new URL("http://127.0.0.1:3000"),
    pattern: "scanner",
    schedule: false,
    intensity: 1,
    durationMs: 10_000,
    seed: 3,
    maxRps: 500,
    maxRequests: 1000,
    concurrency: 5,
    logDir,
  });

  it("plans one wave for a pattern and a seeded sequence for a schedule", () => {
    expect(planRun(base("x"))).toEqual([
      { pattern: "scanner", startMs: 0, durationMs: 10_000, intensity: 1 },
    ]);
    const scheduled = { ...base("x"), pattern: undefined, schedule: true, durationMs: 3_600_000 };
    expect(planRun(scheduled).length).toBeGreaterThan(1);
    expect(planRun(scheduled)).toEqual(planRun(scheduled));
    expect(waveId(3, 0, "quiet")).toBe("wave-3-0-quiet");
  });

  it("runs a wave and writes its truth line", async () => {
    const dir = tempDir();
    const { calls, fetch } = recordingFetch(404);
    const seen: string[] = [];
    const results = await runTraffic(
      { ...base(dir), pattern: "scanner" },
      { fetch, onWave: (r) => seen.push(r.truth.wave_id) },
    );
    expect(calls.map((c) => new URL(c.url).pathname)).toContain("/.env");
    expect(results).toHaveLength(1);
    expect(seen).toEqual(["wave-3-0-scanner"]);
    const truth = trafficTruthLineSchema.parse(
      JSON.parse(readFileSync(join(dir, TRUTH_FILE), "utf8")),
    );
    expect(truth).toMatchObject({ pattern: "scanner", expected_verdict: "attack" });
  });

  it("stops the whole run at the request budget", async () => {
    const dir = tempDir();
    const { calls, fetch } = recordingFetch();
    const results = await runTraffic(
      { ...base(dir), pattern: "bot-flood", maxRequests: 7 },
      { fetch },
    );
    expect(calls).toHaveLength(7);
    expect(results[0]?.stopped).toBe("budget");
  });

  it("runs a short schedule of several waves", async () => {
    const dir = tempDir();
    const { fetch } = recordingFetch();
    const results = await runTraffic(
      { ...base(dir), pattern: undefined, schedule: true, durationMs: 600, seed: 8 },
      { fetch },
    );
    expect(results.length).toBeGreaterThan(1);
  });

  it("writes nothing when aborted before the first wave", async () => {
    const dir = tempDir();
    const stop = new AbortController();
    stop.abort();
    const { calls, fetch } = recordingFetch();
    const scheduled = { ...base(dir), pattern: undefined, schedule: true, durationMs: 60_000 };
    const results = await runTraffic(scheduled, { fetch, signal: stop.signal });
    expect(calls).toHaveLength(0);
    expect(results.length).toBeLessThanOrEqual(1);
    expect(() => readFileSync(join(dir, TRUTH_FILE))).toThrow();
  });

  it("keeps the log line schema separate from the truth schema", () => {
    expect(() => parseRequestLogLine("{}")).toThrow();
  });
});
