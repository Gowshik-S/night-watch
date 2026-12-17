import { describe, expect, it } from "vitest";
import { MAX_EVIDENCE_CHARS, analysisSchema, isBlocking, proposalSchema } from "./agents.js";

describe("agent output schemas", () => {
  it("accepts a well-formed analysis and rejects anything else", () => {
    const ok = { verdict: "attack", confidence: 0.8, attack_type: "flood", evidence: "Fast." };
    expect(analysisSchema.parse(ok)).toEqual(ok);
    expect(analysisSchema.safeParse({ ...ok, verdict: "maybe" }).success).toBe(false);
    expect(analysisSchema.safeParse({ ...ok, confidence: 1.5 }).success).toBe(false);
    expect(analysisSchema.safeParse({ ...ok, attack_type: null }).success).toBe(true);
    expect(
      analysisSchema.safeParse({ ...ok, evidence: "x".repeat(MAX_EVIDENCE_CHARS + 1) }).success,
    ).toBe(false);
    expect(analysisSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });

  it("accepts only the fixed list of actions", () => {
    const ok = { action: "slow_down", duration_seconds: 60, reason: "Fast." };
    expect(proposalSchema.parse(ok)).toEqual(ok);
    expect(proposalSchema.safeParse({ ...ok, action: "ban" }).success).toBe(false);
    expect(proposalSchema.safeParse({ ...ok, duration_seconds: 1.5 }).success).toBe(false);
    expect(proposalSchema.safeParse({ ...ok, duration_seconds: -1 }).success).toBe(false);
  });

  it("knows which actions limit a visitor", () => {
    expect(isBlocking("slow_down")).toBe(true);
    expect(isBlocking("trap")).toBe(true);
    expect(isBlocking("watch")).toBe(false);
    expect(isBlocking("request_fix")).toBe(false);
  });
});
