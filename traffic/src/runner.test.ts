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
import { decideBudget, newRunId, planRun, prepareRun, runTraffic, waveId } from "./run.js";
import {
  buildInit,
  runWave,
  stopReason,
  type FetchLike,
  type RunContext,
  type WaveIdentity,
} from "./runner.js";
import { planSchedule, scheduleTimings } from "./schedule.js";
import { createRng } from "./rng.js";
import { TRUTH_FILE, appendTruth } from "./truth.js";

const ID: WaveIdentity = { runId: "run-test", waveId: "wave-1" };

function truthLines(dir: string): TrafficTruthLine[] {
  return readFileSync(join(dir, TRUTH_FILE), "utf8")
    .trim()
    .split("\n")
    .map((line) => trafficTruthLineSchema.parse(JSON.parse(line)));
}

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
    const started: TrafficTruthLine[] = [];
    const result = await runWave(
      ID,
      wave([visitor([get("/a"), get("/b")]), visitor([get("/c")], "v-2")]),
      5_000,
      context(fetch),
      (line) => started.push(line),
    );
    expect(started).toEqual([
      expect.objectContaining({ event: "started", run_id: "run-test", wave_id: "wave-1" }),
    ]);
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
      event: "ended",
      run_id: "run-test",
      wave_id: "wave-1",
      pattern: "bot-flood",
      visitor_ids: ["v-1", "v-2"],
      address: "203.0.113.5",
      expected_verdict: "attack",
      sent: 3,
      failed: 0,
    });
  });

  it("lists only the visitors that actually sent requests", async () => {
    const { fetch } = recordingFetch();
    const late = { ...visitor([get("/late")], "v-late"), startMs: 5_000 };
    const result = await runWave(
      ID,
      wave([visitor([get("/a")]), late, visitor([], "v-idle")]),
      50,
      context(fetch),
    );
    expect(result.truth.visitor_ids).toEqual(["v-1"]);
  });

  it("keeps the global rate cap across many visitors at once", async () => {
    const times: number[] = [];
    const fetch: FetchLike = () => {
      times.push(Date.now());
      return Promise.resolve(new Response("{}"));
    };
    const visitors = Array.from({ length: 30 }, (_, i) =>
      visitor([get("/a"), get("/b")], `v-${String(i)}`),
    );
    const started = Date.now();
    const result = await runWave(
      ID,
      wave(visitors),
      10_000,
      context(fetch, { limiter: new RateLimiter(100), concurrency: new Semaphore(30) }),
    );
    expect(result.sent).toBe(60);
    // 60 requests at 100/s: the last can't start before ~590 ms, however many visitors run at once
    // (without the shared limiter, 30 visitors x 2 requests would all go out at once).
    expect(Math.max(...times) - started).toBeGreaterThanOrEqual(560);
  });

  it("counts requests that fail without a response", async () => {
    const result = await runWave(
      ID,
      wave([visitor([get("/a")])]),
      5_000,
      context(() => Promise.reject(new Error("refused"))),
    );
    expect(result).toMatchObject({ sent: 0, failed: 1, stopped: "completed" });
    expect(result.truth.visitor_ids).toEqual(["v-1"]);
  });

  it("stops at the request budget", async () => {
    const { calls, fetch } = recordingFetch();
    const result = await runWave(
      ID,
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
      ID,
      wave([visitor([get("/a"), get("/b", 5_000)])]),
      50,
      context(fetch),
    );
    expect(calls).toHaveLength(1);
    expect(result.stopped).toBe("deadline");
  });

  it("lets a request in flight at the deadline finish and counts it as sent", async () => {
    const calls: string[] = [];
    const slow: FetchLike = (url, init) => {
      calls.push(url.pathname);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(new Response("{}"));
        }, 120);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      });
    };
    const result = await runWave(
      ID,
      wave([visitor([get("/a"), get("/b")])]),
      40,
      context(slow, { drainMs: 5_000 }),
    );
    // `/a` was answered after the deadline: it is sent, and `/b` never starts.
    expect(calls).toEqual(["/a"]);
    expect(result).toMatchObject({ sent: 1, failed: 0, cut: 0, stopped: "deadline" });
    expect(result.truth).toMatchObject({ sent: 1, failed: 0, visitor_ids: ["v-1"] });
  });

  it("cuts a request still open when the drain time runs out", async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    const started = Date.now();
    const result = await runWave(
      ID,
      wave([visitor([get("/a")])]),
      30,
      context(hanging, { drainMs: 30 }),
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result).toMatchObject({ sent: 0, failed: 0, cut: 1, stopped: "deadline" });
    // The target may have seen the cut request, so its visitor is listed.
    expect(result.truth.visitor_ids).toEqual(["v-1"]);
  });

  it("cuts requests in flight at once when the run is aborted", async () => {
    const stop = new AbortController();
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
        stop.abort();
      });
    const result = await runWave(
      ID,
      wave([visitor([get("/a")])]),
      5_000,
      context(hanging, { signal: stop.signal, drainMs: 60_000 }),
    );
    expect(result).toMatchObject({ sent: 0, failed: 0, cut: 1, stopped: "aborted" });
  });

  it("stops when the run is aborted, even before it starts", async () => {
    const stop = new AbortController();
    stop.abort();
    const { calls, fetch } = recordingFetch();
    const result = await runWave(
      ID,
      wave([visitor([get("/a")])]),
      5_000,
      context(fetch, { signal: stop.signal }),
    );
    expect(calls).toHaveLength(0);
    expect(result.stopped).toBe("aborted");
    expect(result.truth.visitor_ids).toEqual([]);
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
    const dir = join(tempDir(), "truth");
    const line: TrafficTruthLine = {
      event: "ended",
      run_id: "run-1",
      wave_id: "run-1-0-quiet",
      pattern: "quiet",
      started_at: "2026-01-01T00:00:00.000Z",
      ended_at: "2026-01-01T00:01:00.000Z",
      visitor_ids: ["v-1"],
      address: "mixed",
      expected_verdict: "normal",
      sent: 1,
      failed: 0,
    };
    appendTruth(dir, line);
    appendTruth(dir, { ...line, wave_id: "run-1-1-quiet" });
    expect(truthLines(dir).map((l) => l.wave_id)).toEqual(["run-1-0-quiet", "run-1-1-quiet"]);
    expect(() => {
      appendTruth(dir, { ...line, sent: -1 });
    }).toThrow();
  });
});

describe("runTraffic", () => {
  const base = (truthDir: string): TrafficOptions => ({
    target: new URL("http://127.0.0.1:8080"),
    pattern: "scanner",
    schedule: false,
    intensity: 1,
    durationMs: 10_000,
    seed: 3,
    maxRps: 100,
    maxRequests: 1000,
    strict: false,
    concurrency: 5,
    truthDir,
    allowRemote: false,
    sshDrill: undefined,
    sshTarget: { host: "127.0.0.1", port: 2222 },
  });

  it("plans one wave for a pattern and a seeded sequence for a schedule", () => {
    expect(planRun(base("x"))).toEqual([
      { pattern: "scanner", startMs: 0, durationMs: 10_000, intensity: 1 },
    ]);
    const scheduled = { ...base("x"), pattern: undefined, schedule: true, durationMs: 3_600_000 };
    expect(planRun(scheduled).length).toBeGreaterThan(1);
    expect(planRun(scheduled)).toEqual(planRun(scheduled));
    expect(waveId("run-ab12cd34", 0, "quiet")).toBe("run-ab12cd34-0-quiet");
    expect(newRunId()).toMatch(/^run-[0-9a-f]{8}$/);
    expect(newRunId()).not.toBe(newRunId());
  });

  it("plans a whole run up front, deterministically, with a separate address per wave", () => {
    const scheduled = { ...base("x"), pattern: undefined, schedule: true, durationMs: 3_600_000 };
    const a = prepareRun(scheduled, "run-a");
    expect(prepareRun(scheduled, "run-a")).toEqual(a);
    expect(a.plannedRequests).toBe(
      a.waves.reduce((n, w) => n + w.plan.visitors.reduce((m, v) => m + v.requests.length, 0), 0),
    );
    expect(a.waves.every((w) => w.waveId.startsWith("run-a-"))).toBe(true);
    const addresses = a.waves.flatMap((w) => [...new Set(w.plan.visitors.map((v) => v.address))]);
    expect(new Set(addresses).size).toBe(addresses.length);
    // Attack waves don't all come from one range.
    const attackRanges = new Set(
      a.waves
        .filter((w) => w.wave.pattern !== "quiet" && w.wave.pattern !== "student-rush")
        .map((w) => w.plan.address.split(".").slice(0, 3).join(".")),
    );
    expect(attackRanges.size).toBeGreaterThan(1);
  });

  it("sizes the budget so a 6-hour schedule is not cut short", () => {
    const night = {
      ...base("x"),
      pattern: undefined,
      schedule: true,
      intensity: 3,
      durationMs: 6 * 60 * 60 * 1000,
      maxRequests: undefined,
    };
    const planned = prepareRun(night, "run-n").plannedRequests;
    expect(planned).toBeGreaterThan(5_000);
    const budget = decideBudget(planned, undefined, false);
    expect(budget).toMatchObject({ planned, warning: undefined, refuse: false });
    expect(budget.budget).toBeGreaterThanOrEqual(planned);
    expect(budget.budget).toBeLessThanOrEqual(Math.ceil(planned * 1.1) + 10);
  });

  it("warns about an explicit budget below the plan, and refuses it with --strict", () => {
    expect(decideBudget(8_000, 10_000, true)).toEqual({
      budget: 10_000,
      planned: 8_000,
      warning: undefined,
      refuse: false,
    });
    const short = decideBudget(8_000, 5_000, false);
    expect(short).toMatchObject({ budget: 5_000, refuse: false });
    expect(short.warning).toMatch(/5000 is below the 8000 requests planned/);
    expect(decideBudget(8_000, 5_000, true).refuse).toBe(true);
    expect(decideBudget(20_000_000, undefined, false).budget).toBe(10_000_000);
  });

  it("runs a wave and writes its started and ended truth lines", async () => {
    const dir = tempDir();
    const { calls, fetch } = recordingFetch(404);
    const seen: string[] = [];
    const prepared = prepareRun({ ...base(dir), pattern: "scanner" }, "run-5c4e");
    const results = await runTraffic(
      { ...base(dir), pattern: "scanner" },
      { fetch, prepared, onWave: (r) => seen.push(r.truth.wave_id) },
    );
    expect(calls.map((c) => new URL(c.url).pathname)).toContain("/.env");
    expect(results).toHaveLength(1);
    expect(seen).toEqual(["run-5c4e-0-scanner"]);
    const [started, ended] = truthLines(dir);
    expect(started).toMatchObject({
      event: "started",
      run_id: "run-5c4e",
      wave_id: "run-5c4e-0-scanner",
      pattern: "scanner",
      expected_verdict: "attack",
    });
    expect(ended).toMatchObject({
      event: "ended",
      wave_id: "run-5c4e-0-scanner",
      sent: calls.length,
      visitor_ids: [results[0]?.truth.visitor_ids[0]],
    });
  });

  it("gives every run its own run ID, so the same seed never repeats a wave ID", async () => {
    const dir = tempDir();
    const { fetch } = recordingFetch(404);
    const quick = { ...base(dir), durationMs: 100 };
    await runTraffic(quick, { fetch });
    await runTraffic(quick, { fetch });
    const ids = truthLines(dir)
      .filter((l) => l.event === "ended")
      .map((l) => l.wave_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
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
    expect(truthLines(dir).map((l) => l.event)).toEqual(["started", "ended"]);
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
