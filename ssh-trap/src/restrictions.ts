import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  expiryProblem,
  sshRestrictionSchema,
  type SshActionKind,
  type SshActionState,
  type SshRestriction,
} from "@night-watch/shared";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.js";

export const STATE_FILE = "restrictions.json";
/** The address a lockdown is recorded under: it covers everyone. */
export const LOCKDOWN_ADDRESS = "*";
/** How long an action is remembered after it expires, so a late replay still gets `expired`. */
export const FORGET_AFTER_MS = 60 * 60 * 1000;
export const MAX_REMEMBERED = 10_000;

export type ApplyResult =
  | { readonly status: "applied"; readonly restriction: SshRestriction }
  | {
      readonly status: "unchanged";
      readonly state: SshActionState;
      readonly restriction: SshRestriction | undefined;
    }
  | { readonly status: "conflict" | "invalid"; readonly reason: string };

interface Remembered {
  readonly restriction: SshRestriction;
  removed: boolean;
}

const stateSchema = z.strictObject({
  version: z.literal(1),
  actions: z.array(z.strictObject({ restriction: sshRestrictionSchema, removed: z.boolean() })),
  /** Action IDs in force: one block per address, at most one lockdown. */
  active: z.array(z.string()),
});

const expiresMs = (r: SshRestriction): number => Date.parse(r.expires_at);

/**
 * The blocks and the lockdown the decoy enforces, kept in `<dir>/restrictions.json` (rewritten
 * atomically after every change) so they survive a restart and still expire on time. Action IDs
 * make every change idempotent, exactly like the demo shop's limits: the same action_id again is a
 * no-op that reports the action's state, also after it expired.
 */
export class RestrictionStore {
  private readonly actions = new Map<string, Remembered>();
  /** Action ID in force per address (`*` for the lockdown). */
  private readonly active = new Map<string, string>();
  private readonly path: string;

  constructor(
    dir: string,
    private readonly now: () => number = Date.now,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = join(dir, STATE_FILE);
    this.load();
  }

  /** Puts a block on `address` (kind `ssh_block`) or starts the lockdown (`ssh_lockdown`). */
  apply(kind: SshActionKind, address: string, actionId: string, expiresAt: string): ApplyResult {
    this.prune();
    const target = kind === "ssh_lockdown" ? LOCKDOWN_ADDRESS : address;
    const seen = this.actions.get(actionId);
    if (seen !== undefined) {
      if (seen.restriction.kind !== kind || seen.restriction.address !== target)
        return { status: "conflict", reason: "action_id already used for a different restriction" };
      const state = this.stateOf(seen);
      return {
        status: "unchanged",
        state,
        restriction: state === "active" ? seen.restriction : undefined,
      };
    }
    const nowMs = this.now();
    const expiresAtMs = Date.parse(expiresAt);
    // A replay of an action whose time has passed is already done: report it as expired.
    if (expiresAtMs <= nowMs)
      return { status: "unchanged", state: "expired", restriction: undefined };
    const problem = expiryProblem(expiresAtMs, nowMs);
    if (problem !== undefined) return { status: "invalid", reason: problem };
    const restriction: SshRestriction = {
      kind,
      address: target,
      action_id: actionId,
      created_at: new Date(nowMs).toISOString(),
      expires_at: new Date(expiresAtMs).toISOString(),
    };
    this.actions.set(actionId, { restriction, removed: false });
    this.active.set(target, actionId);
    this.forgetOldest();
    this.save();
    return { status: "applied", restriction };
  }

  /** Removes the block on `address` (or the lockdown for `*`); returns whether there was one. */
  remove(address: string): boolean {
    this.prune();
    const actionId = this.active.get(address);
    if (actionId === undefined) return false;
    const seen = this.actions.get(actionId);
    if (seen !== undefined) seen.removed = true;
    this.active.delete(address);
    this.save();
    return true;
  }

  byAction(actionId: string): { state: SshActionState; restriction: SshRestriction | undefined } {
    this.prune();
    const seen = this.actions.get(actionId);
    if (seen === undefined) return { state: "unknown", restriction: undefined };
    const state = this.stateOf(seen);
    return { state, restriction: state === "active" ? seen.restriction : undefined };
  }

  /** The block in force on an address, if any. */
  blockOn(address: string): SshRestriction | undefined {
    return this.current(address);
  }

  /** The lockdown in force, if any. */
  lockdown(): SshRestriction | undefined {
    return this.current(LOCKDOWN_ADDRESS);
  }

  blocks(): SshRestriction[] {
    this.prune();
    return [...this.active.entries()]
      .filter(([address]) => address !== LOCKDOWN_ADDRESS)
      .flatMap(([, id]) => {
        const seen = this.actions.get(id);
        return seen === undefined ? [] : [seen.restriction];
      });
  }

  /** Drops expired restrictions, and forgets actions that expired more than an hour ago. */
  prune(): void {
    const nowMs = this.now();
    let changed = false;
    for (const [address, id] of this.active) {
      const seen = this.actions.get(id);
      if (seen === undefined || expiresMs(seen.restriction) <= nowMs) {
        this.active.delete(address);
        changed = true;
      }
    }
    for (const [id, seen] of this.actions)
      if (expiresMs(seen.restriction) + FORGET_AFTER_MS <= nowMs) {
        this.actions.delete(id);
        changed = true;
      }
    if (changed) this.save();
  }

  /** Prunes every `intervalMs` until the returned function is called. Never keeps Node alive. */
  startSweeper(intervalMs = 1000): () => void {
    const timer = setInterval(() => {
      this.prune();
    }, intervalMs);
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  }

  private current(address: string): SshRestriction | undefined {
    const id = this.active.get(address);
    const seen = id === undefined ? undefined : this.actions.get(id);
    if (seen === undefined || expiresMs(seen.restriction) <= this.now()) return undefined;
    return seen.restriction;
  }

  private stateOf(seen: Remembered): SshActionState {
    if (expiresMs(seen.restriction) <= this.now()) return "expired";
    if (seen.removed) return "removed";
    return this.active.get(seen.restriction.address) === seen.restriction.action_id
      ? "active"
      : "replaced";
  }

  private forgetOldest(): void {
    // Maps keep insertion order, so the first keys are the oldest actions.
    for (const id of this.actions.keys()) {
      if (this.actions.size <= MAX_REMEMBERED) break;
      if ([...this.active.values()].includes(id)) continue;
      this.actions.delete(id);
    }
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    const parsed = stateSchema.safeParse(JSON.parse(readFileSync(this.path, "utf8")));
    if (!parsed.success) throw new Error(`${this.path} is not a valid restrictions file`);
    for (const entry of parsed.data.actions)
      this.actions.set(entry.restriction.action_id, { ...entry });
    for (const id of parsed.data.active) {
      const seen = this.actions.get(id);
      if (seen !== undefined && !seen.removed) this.active.set(seen.restriction.address, id);
    }
    this.prune();
  }

  private save(): void {
    const state: z.infer<typeof stateSchema> = {
      version: 1,
      actions: [...this.actions.values()].map((seen) => ({ ...seen })),
      active: [...this.active.values()],
    };
    writeFileAtomic(this.path, `${JSON.stringify(state)}\n`, 0o600);
  }
}
