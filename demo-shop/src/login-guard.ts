/** Failed logins allowed per account, and per visitor, within one window. */
export const DEFAULT_MAX_FAILURES = 5;
export const DEFAULT_FAILURE_WINDOW_MS = 60_000;
/** Most accounts and visitors tracked at once; past that, expired then oldest keys are dropped. */
export const DEFAULT_MAX_TRACKED = 50_000;

export interface LoginGuardOptions {
  readonly maxFailures?: number;
  readonly windowMs?: number;
  readonly maxTracked?: number;
  readonly now?: () => number;
}

export type LoginAdmission =
  { readonly allowed: true } | { readonly allowed: false; readonly retryAfterSeconds: number };

/** The keys one login attempt counts against: its account and its visitor. */
export function loginKeys(username: string, visitorId: string): readonly string[] {
  return [`account:${username}`, `visitor:${visitorId}`];
}

/**
 * Counts failed logins per key in a sliding window. Once a key has `maxFailures` failures within
 * `windowMs`, further attempts are refused until the oldest of them is older than the window, so
 * every lockout expires on its own. Successful logins are never counted.
 */
export class LoginGuard {
  /** Per key, the times of its most recent failures (at most `maxFailures`), oldest first. */
  private readonly failures = new Map<string, number[]>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly maxTracked: number;
  private readonly now: () => number;

  constructor(options: LoginGuardOptions = {}) {
    this.maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILURES;
    this.windowMs = options.windowMs ?? DEFAULT_FAILURE_WINDOW_MS;
    this.maxTracked = options.maxTracked ?? DEFAULT_MAX_TRACKED;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.failures.size;
  }

  /** Whether an attempt counting against `keys` may go ahead, or how long to wait. */
  check(keys: readonly string[]): LoginAdmission {
    const nowMs = this.now();
    let waitMs = 0;
    for (const key of keys) {
      const times = this.recent(key, nowMs);
      const oldest = times[0];
      if (times.length >= this.maxFailures && oldest !== undefined)
        waitMs = Math.max(waitMs, oldest + this.windowMs - nowMs);
    }
    if (waitMs <= 0) return { allowed: true };
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
  }

  /** Records one failed login against every key. */
  fail(keys: readonly string[]): void {
    const nowMs = this.now();
    for (const key of keys) {
      const times = [...this.recent(key, nowMs), nowMs].slice(-this.maxFailures);
      // Re-inserting keeps the map in order of last failure, oldest first.
      this.failures.delete(key);
      this.failures.set(key, times);
    }
    if (this.failures.size > this.maxTracked) this.shrink(nowMs);
  }

  /** The key's failures still inside the window; drops the key when none are. */
  private recent(key: string, nowMs: number): number[] {
    const times = this.failures.get(key);
    if (times === undefined) return [];
    const kept = times.filter((time) => time + this.windowMs > nowMs);
    if (kept.length === 0) this.failures.delete(key);
    return kept;
  }

  private shrink(nowMs: number): void {
    for (const key of this.failures.keys()) this.recent(key, nowMs);
    for (const key of this.failures.keys()) {
      if (this.failures.size <= this.maxTracked) break;
      this.failures.delete(key);
    }
  }
}
