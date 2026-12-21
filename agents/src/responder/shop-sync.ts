import { isSshLimit, type LimitKind } from "@night-watch/shared";
import { setActionStatus, stillValid, type ActionRecord } from "../db/actions.js";
import type { Db } from "../db/database.js";
import { appendEvent, lastShopBootId } from "../db/events.js";
import type { LimitsClient } from "./limits-client.js";

/** What `ShopWatcher.sync` found. */
export interface ShopSync {
  /** The shop's boot ID now, or undefined when it couldn't be asked. */
  readonly bootId: string | undefined;
  readonly restarted: boolean;
  /** Action IDs applied again after a restart. */
  readonly reapplied: readonly string[];
  /** Action IDs that could not be applied again (now marked failed). */
  readonly lost: readonly string[];
}

/** A short error message for the records. */
export function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/** Notices demo-shop restarts by their boot ID and puts the lost limits back. */
export class ShopWatcher {
  constructor(
    private readonly db: Db,
    private readonly client: LimitsClient | undefined,
    private readonly now: () => number,
  ) {}

  /**
   * Checks the demo shop's boot ID. The shop keeps limits in memory, so a new boot ID means every
   * limit was lost: each still-valid limit the shop no longer holds is applied again with its own
   * action_id (a `shop_restarted` event, then `action_reapplied` per limit). A limit that can't be
   * applied again is marked failed. Safe to call on every tick.
   */
  async sync(): Promise<ShopSync> {
    const none: ShopSync = { bootId: undefined, restarted: false, reapplied: [], lost: [] };
    const client = this.client;
    if (client === undefined) return none;
    let state: Awaited<ReturnType<typeof client.list>>;
    try {
      state = await client.list();
    } catch {
      return none;
    }
    const previous = lastShopBootId(this.db);
    const nowMs = this.now();
    if (previous === state.boot_id) return { ...none, bootId: state.boot_id };
    if (previous === undefined) {
      appendEvent(this.db, { type: "shop_boot_seen", data: { boot_id: state.boot_id } }, nowMs);
      return { ...none, bootId: state.boot_id };
    }
    const held = new Set(state.limits.map((limit) => limit.action_id));
    // Blocks at the ssh-trap are the SshResponder's to put back.
    const missing = stillValid(this.db, nowMs).filter(
      (action) => !isSshLimit(action.kind) && !held.has(action.actionId),
    );
    appendEvent(
      this.db,
      {
        type: "shop_restarted",
        data: { boot_id: state.boot_id, previous_boot_id: previous, limits_lost: missing.length },
      },
      nowMs,
    );
    const reapplied: string[] = [];
    const lost: string[] = [];
    for (const action of missing) {
      const result = await this.reapply(client, action);
      if (result === "reapplied") reapplied.push(action.actionId);
      else if (result === "lost") lost.push(action.actionId);
    }
    return { bootId: state.boot_id, restarted: true, reapplied, lost };
  }

  /** Applies a lost limit again with the same action_id. */
  private async reapply(
    client: LimitsClient,
    action: ActionRecord,
  ): Promise<"reapplied" | "expired" | "lost"> {
    const base = { incidentId: action.incidentId, actionId: action.actionId };
    if (action.expiresAtMs === null) return "lost";
    let problem: string;
    try {
      const outcome = await client.put(action.target, {
        action_id: action.actionId,
        kind: action.kind as LimitKind,
        expires_at: new Date(action.expiresAtMs).toISOString(),
      });
      if (outcome.status !== "rejected" && outcome.state === "active") {
        appendEvent(
          this.db,
          { type: "action_reapplied", ...base, data: { kind: action.kind, target: action.target } },
          this.now(),
        );
        return "reapplied";
      }
      if (outcome.status !== "rejected" && outcome.state === "expired") {
        setActionStatus(this.db, action.actionId, "expired", this.now());
        return "expired";
      }
      problem =
        outcome.status === "rejected"
          ? `shop answered ${String(outcome.httpStatus)}: ${outcome.reason}`
          : `shop reports the action as ${outcome.state}`;
    } catch (error) {
      problem = errorText(error);
    }
    appendEvent(
      this.db,
      { type: "action_reapply_failed", ...base, data: { error: problem } },
      this.now(),
    );
    setActionStatus(this.db, action.actionId, "failed", this.now(), {
      error: `lost when the demo shop restarted: ${problem}`.slice(0, 200),
    });
    return "lost";
  }
}
