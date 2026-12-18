import { createHash } from "node:crypto";
import { newDecoyKey } from "@night-watch/shared";
import type { Db } from "../db/database.js";
import {
  activeDecoyKey,
  decoyKeyByAction,
  listDecoyKeys,
  retiredDecoyKeys,
  rotateDecoyKey,
  setDecoyKeyPush,
  type DecoyKeyRecord,
} from "../db/decoy-keys.js";
import type { DecoyKeyClient } from "./decoy-key-client.js";

export const ROTATE_DECOY_KEY = "rotate_decoy_key";

/**
 * The rotation's action ID: one rotation per incident and decoy key used, however often its
 * workflow runs. A new key used later in the same incident gets a new rotation. Without a key ID
 * (nothing recorded which key was used) it is one rotation per incident.
 */
export function rotationActionId(incidentId: number, usedKeyId?: string): string {
  const parts = [
    ROTATE_DECOY_KEY,
    String(incidentId),
    ...(usedKeyId === undefined ? [] : [usedKeyId]),
  ];
  const digest = createHash("sha256").update(parts.join("|"), "utf8").digest("hex");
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

  /**
   * Rotates the key for `incidentId`. With `usedKeyIds` (the keys the incident's visitor sent,
   * oldest first) there is one rotation per key used: a key already rotated for this incident is not
   * rotated again, a retired key needs nothing (it is no longer served), and the active key (or the
   * shop's own start-up key, unknown to the database, while no key was issued yet) is replaced.
   * Returns the last rotation that applies, or undefined when none does.
   */
  async rotateFor(incidentId: number): Promise<RotateResult>;
  async rotateFor(
    incidentId: number,
    usedKeyIds: readonly string[],
  ): Promise<RotateResult | undefined>;
  async rotateFor(
    incidentId: number,
    usedKeyIds: readonly string[] = [],
  ): Promise<RotateResult | undefined> {
    if (usedKeyIds.length === 0) return this.rotateOnce(incidentId, rotationActionId(incidentId));
    let result: RotateResult | undefined;
    for (const keyId of new Set(usedKeyIds)) {
      const actionId = rotationActionId(incidentId, keyId);
      if (decoyKeyByAction(this.db, actionId) !== undefined || this.isServed(keyId))
        result = await this.rotateOnce(incidentId, actionId);
    }
    return result;
  }

  /** Whether `keyId` is the key the shop serves now, as far as the database knows. */
  private isServed(keyId: string): boolean {
    const active = activeDecoyKey(this.db);
    if (active !== undefined) return active.keyId === keyId;
    return !listDecoyKeys(this.db).some((key) => key.keyId === keyId);
  }

  private async rotateOnce(incidentId: number, actionId: string): Promise<RotateResult> {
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
