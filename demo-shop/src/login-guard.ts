export interface LoginGuardOptions {
  /** Failed logins one visitor may make per window before it is refused. */
  readonly maxFailuresPerVisitor?: number;
  /** Failed logins one account may get per window, from any visitors, before it is refused. */
  readonly maxFailuresPerAccount?: number;
  /** How long a failed login counts; a refusal lasts until the oldest counted failure is this old. */
  readonly windowMs?: number;
  /** Most visitors and accounts tracked at once; the oldest are forgotten first. */
  readonly maxTracked?: number;
  readonly now?: () => number;
}

export const DEFAULT_MAX_FAILURES_PER_VISITOR = 5;
export const DEFAULT_MAX_FAILURES_PER_ACCOUNT = 10;
export const DEFAULT_LOGIN_WINDOW_MS = 60_000;
export const DEFAULT_MAX_TRACKED = 50_000;

/** Who a login attempt comes from and which account it is for. */
export interface LoginAttempt {
  readonly visitorId: string | undefined;
  readonly username: string;
}

/**
 * Counts failed logins per visitor and per account in a sliding window. Once either has too many,
 * further attempts are refused until enough failures have aged out of the window, so every
 * refusal expires. Successful logins are never counted.
 */
export class LoginGuard {
  /** Failure times (oldest first) per key. Maps keep insertion order, so the first key is oldest. */
  private readonly failures = new Map<string, number[]>();
  private readonly maxPerVisitor: number;
  private readonly maxPerAccount: number;
  private readonly windowMs: number;
  private readonly maxTracked: number;
  private readonly now: () => number;

  constructor(options: LoginGuardOptions = {}) {
    this.maxPerVisitor = options.maxFailuresPerVisitor ?? DEFAULT_MAX_FAILURES_PER_VISITOR;
    this.maxPerAccount = options.maxFailuresPerAccount ?? DEFAULT_MAX_FAILURES_PER_ACCOUNT;
    this.windowMs = options.windowMs ?? DEFAULT_LOGIN_WINDOW_MS;
    this.maxTracked = options.maxTracked ?? DEFAULT_MAX_TRACKED;
    this.now = options.now ?? Date.now;
  }

  get tracked(): number {
    return this.failures.size;
  }

  /** Seconds to wait before trying again, or undefined when the attempt may go ahead. */
  retryAfterSeconds(attempt: LoginAttempt): number | undefined {
    const nowMs = this.now();
    let waitMs = 0;
    for (const [key, max] of this.keysOf(attempt)) {
      const times = this.recent(key, nowMs);
      if (times.length < max) continue;
      // Refused until enough failures leave the window to bring the count under `max`.
      const freedAt = (times[times.length - max] ?? nowMs) + this.windowMs;
      waitMs = Math.max(waitMs, freedAt - nowMs);
    }
    return waitMs > 0 ? Math.max(1, Math.ceil(waitMs / 1000)) : undefined;
  }

  recordFailure(attempt: LoginAttempt): void {
    const nowMs = this.now();
    for (const [key] of this.keysOf(attempt)) {
      const times = this.recent(key, nowMs);
      times.push(nowMs);
      // Re-insert so the key counts as the newest; only the last `max` failures matter.
      this.failures.delete(key);
      this.failures.set(key, times.slice(-Math.max(this.maxPerVisitor, this.maxPerAccount)));
    }
    for (const key of this.failures.keys()) {
      if (this.failures.size <= this.maxTracked) break;
      this.failures.delete(key);
    }
  }

  private keysOf(attempt: LoginAttempt): [string, number][] {
    const keys: [string, number][] = [[`account:${attempt.username}`, this.maxPerAccount]];
    if (attempt.visitorId !== undefined)
      keys.push([`visitor:${attempt.visitorId}`, this.maxPerVisitor]);
    return keys;
  }

  /** The key's failures still inside the window; the key is dropped when there are none. */
  private recent(key: string, nowMs: number): number[] {
    const times = (this.failures.get(key) ?? []).filter((t) => nowMs - t < this.windowMs);
    if (times.length === 0) this.failures.delete(key);
    else this.failures.set(key, times);
    return times;
  }
}
