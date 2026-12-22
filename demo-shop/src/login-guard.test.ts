import { describe, expect, it } from "vitest";
import { LoginGuard, loginKeys } from "./login-guard.js";

function guard(options: { maxTracked?: number } = {}) {
  const clock = { ms: 1_000_000 };
  return {
    clock,
    guard: new LoginGuard({ maxFailures: 3, windowMs: 10_000, now: () => clock.ms, ...options }),
  };
}

describe("loginKeys", () => {
  it("names the account and the visitor when known", () => {
    expect(loginKeys("v-1", "alice")).toEqual(["account:alice", "visitor:v-1"]);
    expect(loginKeys(undefined, "alice")).toEqual(["account:alice"]);
    expect(loginKeys("v-1", undefined)).toEqual(["visitor:v-1"]);
    expect(loginKeys(undefined, undefined)).toEqual([]);
  });
});

describe("LoginGuard", () => {
  it("locks a key out after maxFailures until its window passes", () => {
    const { clock, guard: g } = guard();
    const keys = loginKeys("v-1", "alice");
    for (let i = 0; i < 3; i += 1) {
      expect(g.retryAfterSeconds(keys)).toBeUndefined();
      g.recordFailure(keys);
      clock.ms += 1000;
    }
    expect(g.retryAfterSeconds(keys)).toBe(7);
    expect(g.retryAfterSeconds(["account:alice"])).toBe(7);
    expect(g.retryAfterSeconds(["account:bob"])).toBeUndefined();
    clock.ms += 6_999;
    expect(g.retryAfterSeconds(keys)).toBe(1);
    clock.ms += 1;
    expect(g.retryAfterSeconds(keys)).toBeUndefined();
    expect(g.size).toBe(0);
  });

  it("starts a fresh window once the old one has passed", () => {
    const { clock, guard: g } = guard();
    g.recordFailure(["visitor:v-1"]);
    g.recordFailure(["visitor:v-1"]);
    clock.ms += 10_000;
    g.recordFailure(["visitor:v-1"]);
    g.recordFailure(["visitor:v-1"]);
    expect(g.retryAfterSeconds(["visitor:v-1"])).toBeUndefined();
    g.recordFailure(["visitor:v-1"]);
    expect(g.retryAfterSeconds(["visitor:v-1"])).toBe(10);
  });

  it("waits for the longest lockout among the keys", () => {
    const { clock, guard: g } = guard();
    for (let i = 0; i < 3; i += 1) g.recordFailure(["account:alice"]);
    clock.ms += 4000;
    for (let i = 0; i < 3; i += 1) g.recordFailure(["visitor:v-1"]);
    expect(g.retryAfterSeconds(loginKeys("v-1", "alice"))).toBe(10);
  });

  it("forgets passed windows and keeps at most maxTracked", () => {
    const { clock, guard: g } = guard({ maxTracked: 2 });
    g.recordFailure(["a"]);
    clock.ms += 5000;
    g.recordFailure(["b", "c"]);
    expect(g.size).toBe(2);
    expect(g.retryAfterSeconds(["a"])).toBeUndefined();
    clock.ms += 9_999;
    g.prune();
    expect(g.size).toBe(2);
    clock.ms += 1;
    g.prune();
    expect(g.size).toBe(0);
  });

  it("uses sensible defaults", () => {
    const g = new LoginGuard();
    for (let i = 0; i < 3; i += 1) g.recordFailure(["account:alice"]);
    expect(g.retryAfterSeconds(["account:alice"])).toBe(60);
  });
});
