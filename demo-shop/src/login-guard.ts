export interface LoginGuardOptions {
  /** Failed logins one key (an account or a visitor) may have within the window. */
  readonly maxFailures?: number;
  readonly windowMs?: number;
  /** Most keys tracked at once; the oldest are forgotten first, so memory stays bounded. */
  readonly maxKeys?: number;
  readonly now?: () => number;
}

export type LoginOutcome =
  | { readonly status: "ok" }
  | { readonly status: "failed" }
  | { readonly status: "refused"; readonly retryAfterSeconds: number };

export const DEFAULT_MAX_FAILED_LOGINS = 5;
export const DEFAULT_FAILED_LOGIN_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_LOGIN_KEYS = 50_000;

/** The keys a login attempt counts against: the account, and the visitor when one is known. */
export function loginKeys(username: string, visitorId: string | undefined): string[] {
  return visitorId === undefined
    ? [`account:${username}`]
    : [`account:${username}`, `visitor:${visitorId}`];
}

/** Failure times still inside the window. Pure. */
export function recentFailures(
  times: readonly number[],
  nowMs: number,
  windowMs: number,
): number[] {
  return times.filter((time) => nowMs - time < windowMs);
}

/**
 * Seconds until a key with these recent failures may try again, or 0 when it may try now. Pure.
 * `times` must be oldest first.
 */
export function waitSeconds(
  times: readonly number[],
  nowMs: number,
  windowMs: number,
  maxFailures: number,
): number {
  if (times.length < maxFailures) return 0;
  // The attempt is allowed again once enough of the oldest failures have left the window.
  const freeing = times[times.length - maxFailures] ?? nowMs;
  return Math.max(1, Math.ceil((freeing + windowMs - nowMs) / 1000));
}

/**
 * In-memory failed-login counter per account and per visitor, over a sliding window. Once a key
 * has `maxFailures` failures within `windowMs`, further attempts are refused (429) until the
 * oldest failures leave the window, so every lockout expires on its own. An attempt is counted
 * before the password is checked (so parallel guesses can't slip past the limit) and refunded when
 * it succeeds or could not be checked: successful logins never count.
 */
export class LoginGuard {
  private readonly failures = new Map<string, number[]>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: LoginGuardOptions = {}) {
    this.maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILED_LOGINS;
    this.windowMs = options.windowMs ?? DEFAULT_FAILED_LOGIN_WINDOW_MS;
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_LOGIN_KEYS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.failures.size;
  }

  /** Runs `verify` unless a key is locked out; a false result counts as a failure for every key. */
  async attempt(keys: readonly string[], verify: () => Promise<boolean>): Promise<LoginOutcome> {
    const nowMs = this.now();
    const retryAfterSeconds = Math.max(0, ...keys.map((key) => this.waitFor(key, nowMs)));
    if (retryAfterSeconds > 0) return { status: "refused", retryAfterSeconds };
    for (const key of keys) this.record(key, nowMs);
    let ok: boolean;
    try {
      ok = await verify();
    } catch (error) {
      // Not checked (for example every hash slot was busy): it isn't a failed guess.
      for (const key of keys) this.refund(key, nowMs);
      throw error;
    }
    if (!ok) return { status: "failed" };
    for (const key of keys) this.refund(key, nowMs);
    return { status: "ok" };
  }

  private waitFor(key: string, nowMs: number): number {
    const times = this.failures.get(key);
    if (times === undefined) return 0;
    const recent = recentFailures(times, nowMs, this.windowMs);
    if (recent.length === 0) this.failures.delete(key);
    else this.failures.set(key, recent);
    return waitSeconds(recent, nowMs, this.windowMs, this.maxFailures);
  }

  private record(key: string, nowMs: number): void {
    const times = this.failures.get(key) ?? [];
    times.push(nowMs);
    // Re-inserting moves the key to the end, so the first keys are the least recently failed.
    this.failures.delete(key);
    this.failures.set(key, times);
    for (const oldest of this.failures.keys()) {
      if (this.failures.size <= this.maxKeys) break;
      this.failures.delete(oldest);
    }
  }

  private refund(key: string, nowMs: number): void {
    const times = this.failures.get(key);
    if (times === undefined) return;
    const index = times.lastIndexOf(nowMs);
    if (index >= 0) times.splice(index, 1);
    if (times.length === 0) this.failures.delete(key);
  }
}
