import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOG_SEGMENTS_KEPT,
  DEFAULT_LOG_SEGMENT_BYTES,
  EXPECTED_VERDICT,
  MAX_LIMIT_DURATION_MS,
  TRAFFIC_HARD_MAX_RPS,
  TRAFFIC_PATTERNS,
  actionStateResponseSchema,
  expiryProblem,
  identifierSchema,
  internalTokenProblem,
  isTrafficPattern,
  limitListResponseSchema,
  limitRequestSchema,
  limitSchema,
  nightLogBytes,
  outcomeFor,
  parseRequestLogLine,
  parseSegmentName,
  requestLogLineSchema,
  segmentName,
  sortSegments,
  trafficTruthLineSchema,
  usableInternalToken,
} from "../index.js";

const BOOT = "0123456789abcdef";

const line = {
  ts: "2026-01-01T00:00:00.000Z",
  boot_id: BOOT,
  seq: 0,
  visitor_id: "v-1a2b3c4d",
  address: "203.0.113.10",
  method: "GET",
  path: "/shops",
  status: 200,
  duration_ms: 1.25,
  req_bytes: 0,
  res_bytes: 512,
  user_agent_class: "browser",
  outcome: "ok",
};

describe("identifiers", () => {
  it.each(["v-1", "203.0.113.10", "act:1_2"])("accepts %s", (value) => {
    expect(identifierSchema.safeParse(value).success).toBe(true);
  });

  it.each(["", "a b", "x".repeat(65), "evil\n", "a/b"])("rejects %j", (value) => {
    expect(identifierSchema.safeParse(value).success).toBe(false);
  });
});

describe("request log line", () => {
  it("parses a valid JSON line", () => {
    expect(parseRequestLogLine(JSON.stringify(line))).toEqual(line);
  });

  it("rejects unknown fields, bad enums and bad JSON", () => {
    expect(requestLogLineSchema.safeParse({ ...line, extra: 1 }).success).toBe(false);
    expect(requestLogLineSchema.safeParse({ ...line, outcome: "blocked" }).success).toBe(false);
    expect(requestLogLineSchema.safeParse({ ...line, seq: -1 }).success).toBe(false);
    expect(requestLogLineSchema.safeParse({ ...line, boot_id: "BOOT" }).success).toBe(false);
    expect(requestLogLineSchema.safeParse({ ...line, boot_id: undefined }).success).toBe(false);
    expect(requestLogLineSchema.safeParse({ ...line, ts: "yesterday" }).success).toBe(false);
    expect(() => parseRequestLogLine("{")).toThrow();
  });

  it("derives the outcome from the status", () => {
    expect(outcomeFor(200, false)).toBe("ok");
    expect(outcomeFor(302, false)).toBe("ok");
    expect(outcomeFor(404, false)).toBe("error");
    expect(outcomeFor(500, false)).toBe("error");
    expect(outcomeFor(429, true)).toBe("limited");
  });
});

describe("request log segments", () => {
  it("names segments so they sort in write order and parses them back", () => {
    expect(segmentName(BOOT, 7)).toBe("requests-0123456789abcdef-00000007.jsonl");
    expect(parseSegmentName(segmentName(BOOT, 7))).toEqual({
      name: "requests-0123456789abcdef-00000007.jsonl",
      bootId: BOOT,
      n: 7,
    });
    expect(parseSegmentName("requests.jsonl")).toBeUndefined();
    expect(parseSegmentName("requests-0123456789abcdef-7.jsonl")).toBeUndefined();
    expect(() => segmentName("nope", 1)).toThrow(/boot_id/);
    expect(() => segmentName(BOOT, -1)).toThrow(/segment number/);
  });

  it("orders segments by number across boots and ignores other files", () => {
    const other = "fedcba9876543210";
    const names = [segmentName(BOOT, 10), "notes.txt", segmentName(other, 2), segmentName(BOOT, 9)];
    expect(sortSegments(names).map((s) => s.n)).toEqual([2, 9, 10]);
  });
});

describe("internal token", () => {
  const good = "a1b2c3d4".repeat(4);

  it("accepts a long random token", () => {
    expect(internalTokenProblem(good)).toBeUndefined();
    expect(usableInternalToken(` ${good} `)).toBe(good);
  });

  it.each([
    [undefined, /not set/],
    ["   ", /not set/],
    ["short-token", /at least 32/],
    ["replace-with-a-long-random-string-please", /placeholder.*replace/],
    ["this-is-an-EXAMPLE-token-0123456789abcdef", /placeholder.*example/],
    ["changeme-changeme-changeme-changeme-0", /placeholder.*changeme/],
  ])("rejects %j", (token, message) => {
    expect(internalTokenProblem(token)).toMatch(message);
    expect(usableInternalToken(token)).toBeUndefined();
  });
});

describe("capacity", () => {
  it("keeps a whole night at the hard traffic cap in the default retention", () => {
    const required = nightLogBytes(TRAFFIC_HARD_MAX_RPS, 6);
    expect(DEFAULT_LOG_SEGMENT_BYTES * DEFAULT_LOG_SEGMENTS_KEPT).toBeGreaterThanOrEqual(required);
    expect(nightLogBytes(1, 1)).toBe(3600 * 512);
  });
});

describe("limits", () => {
  const request = { action_id: "act-1", kind: "slow_down", expires_at: "2026-01-01T00:10:00.000Z" };

  it("accepts a limit request and a stored limit", () => {
    expect(limitRequestSchema.parse(request)).toEqual(request);
    expect(
      limitSchema.safeParse({
        ...request,
        visitor_id: "v-1",
        created_at: "2026-01-01T00:00:00.000Z",
      }).success,
    ).toBe(true);
  });

  it("rejects unknown kinds and extra fields", () => {
    expect(limitRequestSchema.safeParse({ ...request, kind: "ban" }).success).toBe(false);
    expect(limitRequestSchema.safeParse({ ...request, note: "x" }).success).toBe(false);
  });

  it("describes the list and action-state responses with the shop's boot_id", () => {
    const limit = { ...request, visitor_id: "v-1", created_at: "2026-01-01T00:00:00.000Z" };
    expect(limitListResponseSchema.safeParse({ boot_id: BOOT, limits: [limit] }).success).toBe(
      true,
    );
    expect(limitListResponseSchema.safeParse({ limits: [limit] }).success).toBe(false);
    const state = {
      boot_id: BOOT,
      action_id: "act-1",
      state: "expired",
      applied: false,
      limit: null,
    };
    expect(actionStateResponseSchema.parse(state)).toEqual(state);
    expect(actionStateResponseSchema.safeParse({ ...state, state: "gone" }).success).toBe(false);
  });

  it("requires an expiry in the future and within the maximum", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    expect(expiryProblem(now, now)).toMatch(/future/);
    expect(expiryProblem(now + MAX_LIMIT_DURATION_MS + 1, now)).toMatch(/24 hours/);
    expect(expiryProblem(now + 60_000, now)).toBeUndefined();
  });
});

describe("traffic truth", () => {
  it("has a verdict for every pattern", () => {
    expect(TRAFFIC_PATTERNS.every(isTrafficPattern)).toBe(true);
    expect(isTrafficPattern("ddos")).toBe(false);
    expect(EXPECTED_VERDICT["student-rush"]).toBe("real_rush");
    expect(EXPECTED_VERDICT["bot-flood"]).toBe("attack");
    expect(EXPECTED_VERDICT.quiet).toBe("normal");
  });

  it("validates started and ended truth lines", () => {
    const started = {
      event: "started",
      run_id: "run-1a2b3c4d",
      wave_id: "run-1a2b3c4d-0-scanner",
      pattern: "scanner",
      started_at: "2026-01-01T00:00:00.000Z",
      address: "198.51.100.7",
      expected_verdict: "attack",
    };
    const ended = {
      ...started,
      event: "ended",
      ended_at: "2026-01-01T00:01:00.000Z",
      visitor_ids: [],
      sent: 0,
      failed: 0,
    };
    expect(trafficTruthLineSchema.parse(started)).toEqual(started);
    expect(trafficTruthLineSchema.parse(ended)).toEqual(ended);
    expect(trafficTruthLineSchema.safeParse({ ...started, ended_at: ended.ended_at }).success).toBe(
      false,
    );
    expect(trafficTruthLineSchema.safeParse({ ...started, run_id: undefined }).success).toBe(false);
    expect(trafficTruthLineSchema.safeParse({ ...ended, sent: -1 }).success).toBe(false);
  });
});
