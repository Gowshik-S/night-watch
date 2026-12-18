import { createHash } from "node:crypto";
import { newDecoyKey } from "@night-watch/shared";
import type { Db } from "../db/database.js";
import {
  activeDecoyKey,
  retiredDecoyKeys,
  rotateDecoyKey,
  setDecoyKeyPush,
  type DecoyKeyRecord,
} from "../db/decoy-keys.js";
import type { DecoyKeyClient } from "./decoy-key-client.js";

export const ROTATE_DECOY_KEY = "rotate_decoy_key";

/** The rotation's action ID: one rotation per incident, however often its workflow runs. */
export function rotationActionId(incidentId: number): string {
  const digest = createHash("sha256")
    .update(`${ROTATE_DECOY_KEY}|${String(incidentId)}`, "utf8")
    .digest("hex");
  return `nw-key-${digest.slice(0, 40)}`;
}

export interface RotateResult {
  readonly actionId: string;
  readonly keyId: string;
  /** True only for the call that issued the key. */
  readonly created: boolean;
  readonly pushStatus: DecoyKeyRecord["pushStatus"];
}

export interface DecoyKeyRotatorOptions {
  /** Undefined when the internal API is not configured: keys are issued but not pushed. */
  readonly client: DecoyKeyClient | undefined;
  readonly now?: () => number;
  readonly newKey?: () => string;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/**
 * The `rotate_decoy_key` action: plain code, always allowed (the keys are fake). Issuing the key is
 * recorded in SQLite first (old key retired, new one "starting"), then pushed to the demo shop,
 * which treats the same action_id again as a no-op. Safe to run twice, also after a crash.
 */
export class DecoyKeyRotator {
  private readonly now: () => number;
  private readonly newKey: () => string;

  constructor(
    private readonly db: Db,
    private readonly options: DecoyKeyRotatorOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.newKey = options.newKey ?? newDecoyKey;
  }

  async rotateFor(incidentId: number): Promise<RotateResult> {
    const actionId = rotationActionId(incidentId);
    const { record, created } = rotateDecoyKey(
      this.db,
      { actionId, incidentId, key: this.newKey() },
      this.now(),
    );
    // A later rotation already replaced this key: nothing left to push for this one.
    const pushStatus =
      record.pushStatus === "done" || record.status !== "active"
        ? record.pushStatus
        : await this.push(record);
    return { actionId, keyId: record.keyId, created, pushStatus };
  }

  /**
   * Makes sure the shop serves the active key (it keeps keys in memory, so a restart loses them).
   * Does nothing until the agents have issued a key. Safe to call on every tick.
   */
  async sync(): Promise<boolean> {
    const active = activeDecoyKey(this.db);
    const client = this.options.client;
    if (active === undefined || client === undefined) return false;
    try {
      const state = await client.get();
      if (state.action_id === active.actionId && active.pushStatus === "done") return false;
    } catch {
      return false;
    }
    return (await this.push(active)) === "done";
  }

  private async push(record: DecoyKeyRecord): Promise<"done" | "failed"> {
    const client = this.options.client;
    if (client === undefined) {
      setDecoyKeyPush(this.db, record, "failed", this.now(), "internal API is not configured");
      return "failed";
    }
    try {
      await client.put({
        action_id: record.actionId,
        key: record.key,
        retired: retiredDecoyKeys(this.db),
      });
      setDecoyKeyPush(this.db, record, "done", this.now());
      return "done";
    } catch (error) {
      setDecoyKeyPush(this.db, record, "failed", this.now(), errorText(error));
      return "failed";
    }
  }
}
