import { describe, expect, it } from "vitest";
import { RateLimiter, RequestBudget, Semaphore, sleep } from "./limiter.js";

const never = new AbortController().signal;

describe("rate limiter", () => {
  it("spaces requests to stay under the cap", async () => {
    const limiter = new RateLimiter(50);
    const started = Date.now();
    for (let i = 0; i < 4; i += 1) await limiter.acquire(never);
    // 4 slots at 20 ms apart: the last starts about 60 ms after the first.
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
  });

  it("stops waiting when aborted", async () => {
    const limiter = new RateLimiter(1);
    await limiter.acquire(never);
    const stop = new AbortController();
    const waiting = limiter.acquire(stop.signal);
    stop.abort();
    await expect(waiting).rejects.toThrow();
  });
});

describe("semaphore", () => {
  it("never runs more than max tasks at once", async () => {
    const semaphore = new Semaphore(2);
    let active = 0;
    let peak = 0;
    const task = async (): Promise<number> => {
      active += 1;
      peak = Math.max(peak, active);
      await sleep(5, never);
      active -= 1;
      return 1;
    };
    const results = await Promise.all(Array.from({ length: 6 }, () => semaphore.run(task)));
    expect(results).toHaveLength(6);
    expect(peak).toBe(2);
  });

  it("frees the slot when a task fails", async () => {
    const semaphore = new Semaphore(1);
    await expect(semaphore.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(semaphore.run(() => Promise.resolve("ok"))).resolves.toBe("ok");
  });
});

describe("request budget and sleep", () => {
  it("hands out exactly the budget", () => {
    const budget = new RequestBudget(2);
    expect([budget.take(), budget.take(), budget.take()]).toEqual([true, true, false]);
    expect(budget.left).toBe(0);
  });

  it("sleeps, and rejects once aborted", async () => {
    await expect(sleep(0, never)).resolves.toBeUndefined();
    await expect(sleep(1, never)).resolves.toBeUndefined();
    const stop = new AbortController();
    stop.abort();
    await expect(sleep(0, stop.signal)).rejects.toThrow();
    await expect(sleep(1000, stop.signal)).rejects.toThrow();
  });
});
