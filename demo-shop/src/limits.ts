import { expiryProblem, type Limit, type LimitRequest } from "@night-watch/shared";

export interface LimitStoreOptions {
  /** Requests a `slow_down` visitor may make per window. */
  readonly slowDownMax: number;
  readonly slowDownWindowMs: number;
  readonly now?: () => number;
}

export type ApplyResult =
  | { readonly status: "applied"; readonly limit: Limit }
  | { readonly status: "unchanged"; readonly limit: Limit | undefined }
  | { readonly status: "conflict"; readonly reason: string }
  | { readonly status: "invalid"; readonly reason: string };

export type Admission =
  | { readonly allowed: true; readonly limit: Limit | undefined }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

interface Entry {
  readonly limit: Limit;
  readonly expiresAtMs: number;
  windowStartMs: number;
  windowCount: number;
}

interface SeenAction {
  readonly visitorId: string;
  readonly kind: Limit["kind"];
  readonly expiresAtMs: number;
}

/**
 * In-memory limits per visitor. Every limit expires and is removed once it does.
 * Action IDs make `apply` idempotent: the same action_id again is a no-op (until it expires).
 */
export class LimitStore {
  private readonly entries = new Map<string, Entry>();
  private readonly actions = new Map<string, SeenAction>();
  private readonly now: () => number;

  constructor(private readonly options: LimitStoreOptions) {
    this.now = options.now ?? Date.now;
  }

  apply(visitorId: string, request: LimitRequest): ApplyResult {
    this.prune();
    const seen = this.actions.get(request.action_id);
    if (seen !== undefined) {
      if (seen.visitorId !== visitorId || seen.kind !== request.kind) {
        return { status: "conflict", reason: "action_id already used for a different limit" };
      }
      return { status: "unchanged", limit: this.entries.get(visitorId)?.limit };
    }
    const nowMs = this.now();
    const expiresAtMs = Date.parse(request.expires_at);
    const problem = expiryProblem(expiresAtMs, nowMs);
    if (problem !== undefined) return { status: "invalid", reason: problem };

    const limit: Limit = {
      visitor_id: visitorId,
      action_id: request.action_id,
      kind: request.kind,
      created_at: new Date(nowMs).toISOString(),
      expires_at: new Date(expiresAtMs).toISOString(),
    };
    this.entries.set(visitorId, { limit, expiresAtMs, windowStartMs: nowMs, windowCount: 0 });
    this.actions.set(request.action_id, { visitorId, kind: request.kind, expiresAtMs });
    return { status: "applied", limit };
  }

  /** Removes the visitor's limit; returns whether there was one. */
  remove(visitorId: string): boolean {
    this.prune();
    return this.entries.delete(visitorId);
  }

  get(visitorId: string): Limit | undefined {
    this.prune();
    return this.entries.get(visitorId)?.limit;
  }

  list(): Limit[] {
    this.prune();
    return [...this.entries.values()].map((entry) => entry.limit);
  }

  /**
   * Counts a request against the visitor's limit. `slow_down` allows `slowDownMax` requests per
   * fixed window and rejects the rest with a Retry-After; `trap` is only recorded for now.
   */
  admit(visitorId: string): Admission {
    const entry = this.entries.get(visitorId);
    const nowMs = this.now();
    if (entry === undefined) return { allowed: true, limit: undefined };
    if (entry.expiresAtMs <= nowMs) {
      this.entries.delete(visitorId);
      return { allowed: true, limit: undefined };
    }
    if (entry.limit.kind !== "slow_down") return { allowed: true, limit: entry.limit };

    const { slowDownMax, slowDownWindowMs } = this.options;
    if (nowMs - entry.windowStartMs >= slowDownWindowMs) {
      entry.windowStartMs = nowMs;
      entry.windowCount = 0;
    }
    if (entry.windowCount < slowDownMax) {
      entry.windowCount += 1;
      return { allowed: true, limit: entry.limit };
    }
    const waitMs = Math.min(entry.windowStartMs + slowDownWindowMs, entry.expiresAtMs) - nowMs;
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
  }

  /** Drops expired limits and expired action IDs. */
  prune(): void {
    const nowMs = this.now();
    for (const [visitorId, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) this.entries.delete(visitorId);
    }
    for (const [actionId, seen] of this.actions) {
      if (seen.expiresAtMs <= nowMs) this.actions.delete(actionId);
    }
  }

  /** Prunes every `intervalMs` until the returned function is called. The timer never keeps Node alive. */
  startSweeper(intervalMs = 1000): () => void {
    const timer = setInterval(() => {
      this.prune();
    }, intervalMs);
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  }
}
