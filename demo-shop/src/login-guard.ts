/** Failed logins allowed per account and per visitor in one window; the next attempt gets 429. */
export const DEFAULT_MAX_FAILED_LOGINS = 3;
/** How long failed logins are counted, from the first one; the lockout ends with the window. */
export const DEFAULT_LOGIN_WINDOW_MS = 60_000;
/** Most windows tracked at once; the oldest are dropped first, so a flood can't use up memory. */
export const DEFAULT_MAX_TRACKED = 50_000;

export interface LoginGuardOptions {
  readonly maxFailures?: number;
  readonly windowMs?: number;
  readonly maxTracked?: number;
  readonly now?: () => number;
}

interface FailureWindow {
  readonly startMs: number;
  failures: number;
}

/** The keys one login attempt counts against: its account and the visitor sending it. */
export function loginKeys(visitorId: string | undefined, username: string | undefined): string[] {
  const keys: string[] = [];
  if (username !== undefined) keys.push(`account:${username}`);
  if (visitorId !== undefined) keys.push(`visitor:${visitorId}`);
  return keys;
}

/**
 * Counts failed logins per key (account or visitor) in a fixed window that starts at the key's
 * first failure. Once a key has `maxFailures` failures, every attempt for it is refused until its
 * window passes, so password guessing slows down. Successful logins never count. Every window
 * expires and is forgotten.
 */
export class LoginGuard {
  private readonly windows = new Map<string, FailureWindow>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly maxTracked: number;
  private readonly now: () => number;

  constructor(options: LoginGuardOptions = {}) {
    this.maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILED_LOGINS;
    this.windowMs = options.windowMs ?? DEFAULT_LOGIN_WINDOW_MS;
    this.maxTracked = options.maxTracked ?? DEFAULT_MAX_TRACKED;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.windows.size;
  }

  /** Seconds to wait when any key is locked out, else undefined (the attempt may go ahead). */
  retryAfterSeconds(keys: readonly string[]): number | undefined {
    const nowMs = this.now();
    let waitMs = 0;
    for (const key of keys) {
      const window = this.current(key, nowMs);
      if (window !== undefined && window.failures >= this.maxFailures)
        waitMs = Math.max(waitMs, window.startMs + this.windowMs - nowMs);
    }
    return waitMs > 0 ? Math.max(1, Math.ceil(waitMs / 1000)) : undefined;
  }

  /** Counts one failed login against every key. */
  recordFailure(keys: readonly string[]): void {
    const nowMs = this.now();
    this.prune(nowMs);
    for (const key of keys) {
      const window = this.current(key, nowMs);
      if (window === undefined) this.windows.set(key, { startMs: nowMs, failures: 1 });
      else window.failures += 1;
    }
    // Maps keep insertion order, so the first keys are the oldest windows.
    for (const key of this.windows.keys()) {
      if (this.windows.size <= this.maxTracked) break;
      this.windows.delete(key);
    }
  }

  /** Drops every window that has passed. Windows are kept in start order, so this stops early. */
  prune(nowMs = this.now()): void {
    for (const [key, window] of this.windows) {
      if (!this.expired(window, nowMs)) break;
      this.windows.delete(key);
    }
  }

  private current(key: string, nowMs: number): FailureWindow | undefined {
    const window = this.windows.get(key);
    if (window === undefined || !this.expired(window, nowMs)) return window;
    this.windows.delete(key);
    return undefined;
  }

  private expired(window: FailureWindow, nowMs: number): boolean {
    return nowMs - window.startMs >= this.windowMs;
  }
}
