import { describe, expect, it } from "vitest";
import {
  EXPECTED_VERDICT,
  MAX_LIMIT_DURATION_MS,
  TRAFFIC_PATTERNS,
  expiryProblem,
  identifierSchema,
  isTrafficPattern,
  limitRequestSchema,
  limitSchema,
  outcomeFor,
  parseRequestLogLine,
  requestLogLineSchema,
  trafficTruthLineSchema,
} from "../index.js";

const line = {
  ts: "2026-01-01T00:00:00.000Z",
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

  it("validates a truth line", () => {
    const truth = {
      wave_id: "wave-1-0",
      pattern: "scanner",
      started_at: "2026-01-01T00:00:00.000Z",
      ended_at: "2026-01-01T00:01:00.000Z",
      visitor_ids: ["v-1"],
      address: "198.51.100.7",
      expected_verdict: "attack",
    };
    expect(trafficTruthLineSchema.parse(truth)).toEqual(truth);
    expect(trafficTruthLineSchema.safeParse({ ...truth, visitor_ids: [] }).success).toBe(false);
  });
});
