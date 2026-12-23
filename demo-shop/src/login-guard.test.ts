import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_FAILURES, LoginGuard, loginKeys } from "./login-guard.js";

function clock(start = 1_000_000) {
  let nowMs = start;
  return {
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("login guard", () => {
  it("keys an attempt by account and by visitor", () => {
    expect(loginKeys("alice", "v-1")).toEqual(["account:alice", "visitor:v-1"]);
  });

  it("refuses after maxFailures failures until the window passes", () => {
    const time = clock();
    const guard = new LoginGuard({ maxFailures: 3, windowMs: 10_000, now: time.now });
    const keys = ["account:alice"];
    for (let i = 0; i < 3; i += 1) {
      expect(guard.check(keys)).toEqual({ allowed: true });
      guard.fail(keys);
      time.advance(1000);
    }
    // The first failure was 3 s ago, so it leaves the window in 7 s.
    expect(guard.check(keys)).toEqual({ allowed: false, retryAfterSeconds: 7 });
    expect(guard.check(["account:bob"])).toEqual({ allowed: true });
    time.advance(6_500);
    expect(guard.check(keys)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    time.advance(500);
    expect(guard.check(keys)).toEqual({ allowed: true });
    time.advance(10_000);
    expect(guard.check(keys)).toEqual({ allowed: true });
    expect(guard.size).toBe(0);
  });

  it("refuses when any one key is locked, with the longest wait", () => {
    const time = clock();
    const guard = new LoginGuard({ maxFailures: 2, windowMs: 5_000, now: time.now });
    guard.fail(["visitor:v-1"]);
    time.advance(2_000);
    guard.fail(["visitor:v-1", "account:a"]);
    guard.fail(["account:a"]);
    expect(guard.check(["account:a", "visitor:v-1"])).toEqual({
      allowed: false,
      retryAfterSeconds: 5,
    });
    expect(guard.check(["account:b", "visitor:v-2"])).toEqual({ allowed: true });
  });

  it("uses the default limits", () => {
    const guard = new LoginGuard();
    for (let i = 0; i < DEFAULT_MAX_FAILURES - 1; i += 1) guard.fail(["account:x"]);
    expect(guard.check(["account:x"]).allowed).toBe(true);
    guard.fail(["account:x"]);
    expect(guard.check(["account:x"]).allowed).toBe(false);
  });

  it("tracks a bounded number of keys, dropping expired then oldest ones", () => {
    const time = clock();
    const guard = new LoginGuard({ maxFailures: 1, windowMs: 1000, maxTracked: 2, now: time.now });
    guard.fail(["account:old"]);
    time.advance(1000);
    guard.fail(["account:a"]);
    guard.fail(["account:b"]);
    expect(guard.size).toBe(2);
    guard.fail(["account:c"]);
    expect(guard.size).toBe(2);
    expect(guard.check(["account:a"]).allowed).toBe(true);
    expect(guard.check(["account:c"]).allowed).toBe(false);
  });
});
