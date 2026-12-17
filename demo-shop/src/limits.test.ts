import { describe, expect, it, vi } from "vitest";
import { LimitStore } from "./limits.js";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");

function store(start = T0) {
  let now = start;
  const limits = new LimitStore({ slowDownMax: 3, slowDownWindowMs: 10_000, now: () => now });
  return {
    limits,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const inMinutes = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

describe("limit store", () => {
  it("applies a limit and lists it", () => {
    const { limits } = store();
    const result = limits.apply("v-1", {
      action_id: "a1",
      kind: "slow_down",
      expires_at: inMinutes(5),
    });
    expect(result).toMatchObject({
      status: "applied",
      limit: { visitor_id: "v-1", kind: "slow_down" },
    });
    expect(limits.get("v-1")?.action_id).toBe("a1");
    expect(limits.list()).toHaveLength(1);
  });

  it("treats the same action_id twice as a no-op, even after removal", () => {
    const { limits } = store();
    const request = { action_id: "a1", kind: "slow_down", expires_at: inMinutes(5) } as const;
    limits.apply("v-1", request);
    expect(limits.apply("v-1", request)).toMatchObject({
      status: "unchanged",
      limit: { action_id: "a1" },
    });
    expect(limits.remove("v-1")).toBe(true);
    expect(limits.apply("v-1", request)).toEqual({ status: "unchanged", limit: undefined });
    expect(limits.list()).toHaveLength(0);
  });

  it("rejects an action_id reused for another visitor or kind", () => {
    const { limits } = store();
    limits.apply("v-1", { action_id: "a1", kind: "slow_down", expires_at: inMinutes(5) });
    expect(
      limits.apply("v-2", { action_id: "a1", kind: "slow_down", expires_at: inMinutes(5) }).status,
    ).toBe("conflict");
    expect(
      limits.apply("v-1", { action_id: "a1", kind: "trap", expires_at: inMinutes(5) }).status,
    ).toBe("conflict");
  });

  it("replaces a visitor's limit with a new action", () => {
    const { limits } = store();
    limits.apply("v-1", { action_id: "a1", kind: "slow_down", expires_at: inMinutes(5) });
    limits.apply("v-1", { action_id: "a2", kind: "trap", expires_at: inMinutes(5) });
    expect(limits.get("v-1")).toMatchObject({ action_id: "a2", kind: "trap" });
  });

  it("rejects expiries in the past or too far ahead", () => {
    const { limits } = store();
    expect(
      limits.apply("v-1", { action_id: "a1", kind: "trap", expires_at: inMinutes(0) }).status,
    ).toBe("invalid");
    expect(
      limits.apply("v-1", { action_id: "a2", kind: "trap", expires_at: inMinutes(25 * 60) }).status,
    ).toBe("invalid");
  });

  it("removes limits and their action IDs when they expire", () => {
    const { limits, advance } = store();
    limits.apply("v-1", { action_id: "a1", kind: "slow_down", expires_at: inMinutes(1) });
    advance(60_000);
    expect(limits.get("v-1")).toBeUndefined();
    expect(limits.remove("v-1")).toBe(false);
    expect(
      limits.apply("v-1", { action_id: "a1", kind: "slow_down", expires_at: inMinutes(2) }).status,
    ).toBe("applied");
  });

  it("rate-limits slow_down visitors with a Retry-After, per window", () => {
    const { limits, advance } = store();
    limits.apply("v-1", { action_id: "a1", kind: "slow_down", expires_at: inMinutes(5) });
    for (let i = 0; i < 3; i += 1) expect(limits.admit("v-1").allowed).toBe(true);
    advance(2_500);
    expect(limits.admit("v-1")).toEqual({ allowed: false, retryAfterSeconds: 8 });
    expect(limits.admit("v-2")).toEqual({ allowed: true, limit: undefined });
    advance(7_500);
    expect(limits.admit("v-1").allowed).toBe(true);
  });

  it("never asks a visitor to wait past the limit's expiry", () => {
    const { limits, advance } = store();
    limits.apply("v-1", {
      action_id: "a1",
      kind: "slow_down",
      expires_at: new Date(T0 + 3_000).toISOString(),
    });
    for (let i = 0; i < 3; i += 1) limits.admit("v-1");
    advance(1_000);
    expect(limits.admit("v-1")).toEqual({ allowed: false, retryAfterSeconds: 2 });
    advance(2_000);
    expect(limits.admit("v-1")).toEqual({ allowed: true, limit: undefined });
  });

  it("lets trapped visitors through for now", () => {
    const { limits } = store();
    limits.apply("v-1", { action_id: "a1", kind: "trap", expires_at: inMinutes(5) });
    for (let i = 0; i < 10; i += 1) expect(limits.admit("v-1").allowed).toBe(true);
  });

  it("sweeps expired limits on a timer", () => {
    vi.useFakeTimers();
    try {
      const { limits, advance } = store();
      limits.apply("v-1", { action_id: "a1", kind: "trap", expires_at: inMinutes(1) });
      const prune = vi.spyOn(limits, "prune");
      const stop = limits.startSweeper(1000);
      advance(60_000);
      vi.advanceTimersByTime(1000);
      expect(prune).toHaveBeenCalledTimes(1);
      stop();
      vi.advanceTimersByTime(5000);
      expect(prune).toHaveBeenCalledTimes(1);
      expect(limits.list()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
