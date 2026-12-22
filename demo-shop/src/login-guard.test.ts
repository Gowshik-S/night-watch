import { describe, expect, it } from "vitest";
import { LoginGuard, loginKeys, recentFailures, waitSeconds } from "./login-guard.js";

const T0 = Date.parse("2026-01-01T00:00:00Z");

function guard(maxKeys?: number) {
  let nowMs = T0;
  const login = new LoginGuard({
    maxFailures: 3,
    windowMs: 60_000,
    now: () => nowMs,
    ...(maxKeys === undefined ? {} : { maxKeys }),
  });
  return {
    login,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

const wrong = () => Promise.resolve(false);
const right = () => Promise.resolve(true);

describe("login guard helpers", () => {
  it("keys an attempt by account and, when known, by visitor", () => {
    expect(loginKeys("alice", undefined)).toEqual(["account:alice"]);
    expect(loginKeys("alice", "v-1")).toEqual(["account:alice", "visitor:v-1"]);
  });

  it("keeps only failures inside the window", () => {
    expect(recentFailures([T0, T0 + 30_000, T0 + 59_000], T0 + 60_000, 60_000)).toEqual([
      T0 + 30_000,
      T0 + 59_000,
    ]);
  });

  it("waits until enough of the oldest failures have left the window", () => {
    expect(waitSeconds([T0, T0 + 1_000], T0 + 2_000, 60_000, 3)).toBe(0);
    expect(waitSeconds([T0, T0 + 1_000, T0 + 2_000], T0 + 2_000, 60_000, 3)).toBe(58);
    expect(waitSeconds([T0, T0 + 1_000, T0 + 2_000], T0 + 59_999, 60_000, 3)).toBe(1);
  });
});

describe("LoginGuard", () => {
  it("refuses an account after too many failures, until the window passes", async () => {
    const { login, advance } = guard();
    for (let i = 0; i < 3; i += 1)
      expect(await login.attempt(["account:alice"], wrong)).toEqual({ status: "failed" });
    advance(10_000);
    expect(await login.attempt(["account:alice"], right)).toEqual({
      status: "refused",
      retryAfterSeconds: 50,
    });
    expect(await login.attempt(["account:bob"], right)).toEqual({ status: "ok" });
    advance(50_000);
    expect(await login.attempt(["account:alice"], right)).toEqual({ status: "ok" });
  });

  it("refuses a visitor that guesses across many accounts", async () => {
    const { login } = guard();
    for (const name of ["a1", "a2", "a3"]) await login.attempt(loginKeys(name, "v-1"), wrong);
    expect((await login.attempt(loginKeys("a4", "v-1"), right)).status).toBe("refused");
    expect((await login.attempt(loginKeys("a4", "v-2"), right)).status).toBe("ok");
  });

  it("never counts successful logins, and lets a user who mistyped twice in", async () => {
    const { login } = guard();
    for (let i = 0; i < 10; i += 1) await login.attempt(["account:alice"], right);
    expect(login.size).toBe(0);
    await login.attempt(["account:alice"], wrong);
    await login.attempt(["account:alice"], wrong);
    expect(await login.attempt(["account:alice"], right)).toEqual({ status: "ok" });
    expect(await login.attempt(["account:alice"], wrong)).toEqual({ status: "failed" });
  });

  it("does not count an attempt whose password could not be checked", async () => {
    const { login } = guard();
    const busy = () => Promise.reject(new Error("busy"));
    for (let i = 0; i < 5; i += 1)
      await expect(login.attempt(["account:alice"], busy)).rejects.toThrow("busy");
    expect(await login.attempt(["account:alice"], right)).toEqual({ status: "ok" });
  });

  it("forgets the oldest keys when full, and expired ones when next checked", async () => {
    const { login, advance } = guard(2);
    for (const key of ["k1", "k2", "k3"]) await login.attempt([key], wrong);
    expect(login.size).toBe(2);
    advance(60_000);
    await login.attempt(["k2"], right);
    expect(login.size).toBe(1);
  });
});
