import { setTimeout as delay } from "node:timers/promises";

/** Spaces requests evenly so the whole run never goes above `perSecond`. Shared by every wave. */
export class RateLimiter {
  private nextAt = 0;

  constructor(
    private readonly perSecond: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Waits for the next free slot; rejects if `signal` aborts first. */
  async acquire(signal: AbortSignal): Promise<void> {
    const now = this.now();
    const at = Math.max(now, this.nextAt);
    this.nextAt = at + 1000 / this.perSecond;
    if (at > now) await delay(at - now, undefined, { signal });
  }
}

/** Runs at most `max` tasks at a time. */
export class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly max: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.max) this.active += 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await task();
    } finally {
      // Hand the slot straight to the next waiter, or free it.
      const next = this.waiting.shift();
      if (next === undefined) this.active -= 1;
      else next();
    }
  }
}

/** The hard cap on total requests for one run. */
export class RequestBudget {
  constructor(private remaining: number) {}

  get left(): number {
    return this.remaining;
  }

  /** Takes one request from the budget; false once it's used up. */
  take(): boolean {
    if (this.remaining <= 0) return false;
    this.remaining -= 1;
    return true;
  }
}

/** Sleeps, rejecting with an AbortError if `signal` aborts first. */
export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms > 0) await delay(ms, undefined, { signal });
  else signal.throwIfAborted();
}
