import { describe, expect, it } from "vitest";
import { LoginGuard } from "./login-guard.js";

function clock(start = 0) {
  const state = { ms: start };
  return { state, now: () => state.ms };
}

describe("login guard", () => {
  it("refuses a visitor after its failures fill the window, and expires the refusal", () => {
    const { state, now } = clock();
    const guard = new LoginGuard({ maxFailuresPerVisitor: 3, windowMs: 10_000, now });
    const attempt = { visitorId: "v-1", username: "alice" };
    for (let i = 0; i < 3; i += 1) {
      expect(guard.retryAfterSeconds(attempt)).toBeUndefined();
      guard.recordFailure(attempt);
      state.ms += 1000;
    }
    // Failures at 0s, 1s and 2s; at 3s the first one ages out at 10s.
    expect(guard.retryAfterSeconds(attempt)).toBe(7);
    expect(guard.retryAfterSeconds({ visitorId: "v-1", username: "bob" })).toBe(7);
    expect(guard.retryAfterSeconds({ visitorId: "v-2", username: "bob" })).toBeUndefined();
    state.ms = 10_000;
    expect(guard.retryAfterSeconds(attempt)).toBeUndefined();
  });

  it("refuses an account guessed at from many visitors", () => {
    const { now } = clock();
    const guard = new LoginGuard({ maxFailuresPerAccount: 2, now });
    guard.recordFailure({ visitorId: "v-1", username: "alice" });
    guard.recordFailure({ visitorId: undefined, username: "alice" });
    expect(guard.retryAfterSeconds({ visitorId: "v-3", username: "alice" })).toBe(60);
    expect(guard.retryAfterSeconds({ visitorId: undefined, username: "bob" })).toBeUndefined();
  });

  it("never waits less than a second", () => {
    const { state, now } = clock();
    const guard = new LoginGuard({ maxFailuresPerVisitor: 1, windowMs: 1000, now });
    guard.recordFailure({ visitorId: "v-1", username: "alice" });
    state.ms = 999;
    expect(guard.retryAfterSeconds({ visitorId: "v-1", username: "carol" })).toBe(1);
  });

  it("forgets keys whose failures left the window, and the oldest when full", () => {
    const { state, now } = clock();
    const guard = new LoginGuard({ maxTracked: 4, windowMs: 1000, now });
    guard.recordFailure({ visitorId: "v-1", username: "alice" });
    expect(guard.tracked).toBe(2);
    state.ms = 1000;
    guard.recordFailure({ visitorId: "v-2", username: "bob" });
    // alice and v-1 are only dropped once they are looked at again.
    expect(guard.retryAfterSeconds({ visitorId: "v-1", username: "alice" })).toBeUndefined();
    expect(guard.tracked).toBe(2);
    guard.recordFailure({ visitorId: "v-3", username: "carol" });
    guard.recordFailure({ visitorId: "v-4", username: "dave" });
    expect(guard.tracked).toBe(4);
  });

  it("keeps only as many failure times as a limit needs", () => {
    const { now } = clock();
    const guard = new LoginGuard({ maxFailuresPerVisitor: 2, maxFailuresPerAccount: 3, now });
    for (let i = 0; i < 50; i += 1) guard.recordFailure({ visitorId: "v-1", username: "alice" });
    expect(guard.retryAfterSeconds({ visitorId: "v-1", username: "alice" })).toBe(60);
    expect(guard.tracked).toBe(2);
  });
});
