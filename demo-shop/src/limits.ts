import {
  expiryProblem,
  type ActionState,
  type Limit,
  type LimitRequest,
} from "@night-watch/shared";

export interface LimitStoreOptions {
  /** Requests a `slow_down` visitor may make per window. */
  readonly slowDownMax: number;
  readonly slowDownWindowMs: number;
  readonly now?: () => number;
  /** How long an action is remembered after it expires, so a late replay still gets `expired`. */
  readonly forgetAfterMs?: number;
  /** Most actions remembered; the oldest are forgotten first. */
  readonly maxRemembered?: number;
}

export type ApplyResult =
  | { readonly status: "applied"; readonly limit: Limit }
  | {
      readonly status: "unchanged";
      readonly state: ActionState;
      readonly limit: Limit | undefined;
    }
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
  readonly limit: Limit;
  readonly expiresAtMs: number;
  removed: boolean;
}

export const DEFAULT_FORGET_AFTER_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_REMEMBERED = 100_000;

/**
 * In-memory limits per visitor. Every limit expires and is removed once it does. Action IDs make
 * `apply` idempotent: the same action_id again is a no-op that reports the action's state, also
 * after it expired (`expired`, never an error). Actions are remembered for `forgetAfterMs` after
 * they expire.
 */
export class LimitStore {
  private readonly entries = new Map<string, Entry>();
  private readonly actions = new Map<string, SeenAction>();
  private readonly now: () => number;
  private readonly forgetAfterMs: number;
  private readonly maxRemembered: number;

  constructor(private readonly options: LimitStoreOptions) {
    this.now = options.now ?? Date.now;
    this.forgetAfterMs = options.forgetAfterMs ?? DEFAULT_FORGET_AFTER_MS;
    this.maxRemembered = options.maxRemembered ?? DEFAULT_MAX_REMEMBERED;
  }

  apply(visitorId: string, request: LimitRequest): ApplyResult {
    this.prune();
    const seen = this.actions.get(request.action_id);
    if (seen !== undefined) {
      if (seen.limit.visitor_id !== visitorId || seen.limit.kind !== request.kind) {
        return { status: "conflict", reason: "action_id already used for a different limit" };
      }
      const state = this.stateOf(seen);
      return { status: "unchanged", state, limit: state === "active" ? seen.limit : undefined };
    }
    const nowMs = this.now();
    const expiresAtMs = Date.parse(request.expires_at);
    // A replay of an action whose time has passed (for example after a restart of the shop) is
    // already done: report it as expired instead of failing.
    if (expiresAtMs <= nowMs) return { status: "unchanged", state: "expired", limit: undefined };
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
    this.remember({ limit, expiresAtMs, removed: false });
    return { status: "applied", limit };
  }

  /** What the store knows about one action ID, with its limit while it is active. */
  byAction(actionId: string): { state: ActionState; limit: Limit | undefined } {
    this.prune();
    const seen = this.actions.get(actionId);
    if (seen === undefined) return { state: "unknown", limit: undefined };
    const state = this.stateOf(seen);
    return { state, limit: state === "active" ? seen.limit : undefined };
  }

  /** Removes the visitor's limit; returns whether there was one. */
  remove(visitorId: string): boolean {
    this.prune();
    const entry = this.entries.get(visitorId);
    if (entry === undefined) return false;
    const seen = this.actions.get(entry.limit.action_id);
    if (seen !== undefined) seen.removed = true;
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

  /** Drops expired limits, and forgets actions that expired more than `forgetAfterMs` ago. */
  prune(): void {
    const nowMs = this.now();
    for (const [visitorId, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) this.entries.delete(visitorId);
    }
    for (const [actionId, seen] of this.actions) {
      if (seen.expiresAtMs + this.forgetAfterMs <= nowMs) this.actions.delete(actionId);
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

  private stateOf(seen: SeenAction): ActionState {
    if (seen.expiresAtMs <= this.now()) return "expired";
    if (seen.removed) return "removed";
    const current = this.entries.get(seen.limit.visitor_id);
    return current?.limit.action_id === seen.limit.action_id ? "active" : "replaced";
  }

  private remember(seen: SeenAction): void {
    this.actions.set(seen.limit.action_id, seen);
    // Maps keep insertion order, so the first keys are the oldest actions.
    for (const actionId of this.actions.keys()) {
      if (this.actions.size <= this.maxRemembered) break;
      this.actions.delete(actionId);
    }
  }
}
