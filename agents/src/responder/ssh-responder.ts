import type { SshActionState, SshLimitKind } from "@night-watch/shared";
import { LOCKDOWN_TARGET } from "../commander/ssh-policy.js";
import {
  getAction,
  listActions,
  noteActionProblem,
  recordAction,
  setActionStatus,
  stillValid,
  supersedeOlder,
  type ActionRecord,
} from "../db/actions.js";
import type { Db } from "../db/database.js";
import type { Decision } from "../db/decisions.js";
import { appendEvent, lastSshTrapBootId } from "../db/events.js";
import { actionIdFor } from "./action-id.js";
import { errorText } from "./shop-sync.js";
import type { SshPutOutcome, SshTrapClient } from "./ssh-client.js";

export interface SshResponderOptions {
  /** Undefined when the ssh-trap's control API is not configured: blocks then fail and are logged. */
  readonly client: SshTrapClient | undefined;
  /** How long a lockdown lasts (it never outlasts the block it comes with). */
  readonly lockdownSeconds: number;
  readonly now?: () => number;
}

export interface SshSync {
  readonly bootId: string | undefined;
  readonly restarted: boolean;
  readonly reapplied: readonly string[];
  readonly lost: readonly string[];
}

const NO_CLIENT = "the ssh-trap control API is not configured";

const isSsh = (a: ActionRecord): boolean => a.kind === "ssh_block" || a.kind === "ssh_lockdown";

/**
 * Carries out `block` decisions on the decoy SSH server, the same way the Responder carries out
 * limits on the demo shop: each block (and lockdown) is recorded as "starting" with an action ID
 * from (incident, kind, target, decision) before the call, and settled from the ssh-trap's answer.
 * A network error, a timeout or a 5xx leaves it "starting" for `reconcile`; a new ssh-trap boot
 * ID puts back every still-valid block it no longer holds. Every block and lockdown expires.
 */
export class SshResponder {
  private readonly now: () => number;
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly options: SshResponderOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  /** Applies a `block` decision to its targets (the address, and `*` for a lockdown). Idempotent. */
  async apply(decision: Decision): Promise<ActionRecord[]> {
    const out: ActionRecord[] = [];
    for (const target of decision.targets) {
      const kind: SshLimitKind = target === LOCKDOWN_TARGET ? "ssh_lockdown" : "ssh_block";
      const seconds =
        kind === "ssh_lockdown"
          ? Math.min(this.options.lockdownSeconds, decision.finalDurationSeconds)
          : decision.finalDurationSeconds;
      const nowMs = this.now();
      const { action, created } = recordAction(
        this.db,
        {
          actionId: actionIdFor(decision.incidentId, kind, target, decision.id),
          decisionId: decision.id,
          incidentId: decision.incidentId,
          kind,
          target,
          status: "starting",
          expiresAtMs: nowMs + seconds * 1000,
        },
        nowMs,
      );
      if (created) await this.call(action);
      out.push(getAction(this.db, action.actionId) ?? action);
    }
    return out;
  }

  /** Settles SSH limits left "starting"; stops at the first unreachable answer. */
  async reconcile(): Promise<ActionRecord[]> {
    const starting = listActions(this.db, { status: "starting" }).filter(
      (a) => isSsh(a) && !this.inFlight.has(a.actionId),
    );
    const client = this.options.client;
    const settled: ActionRecord[] = [];
    for (const action of starting) {
      if (client === undefined) await this.call(action);
      else {
        let state: SshActionState;
        try {
          state = (await client.byAction(action.actionId)).state;
        } catch (error) {
          noteActionProblem(this.db, action.actionId, errorText(error), this.now());
          break;
        }
        if (state === "unknown") await this.call(action);
        else this.settle(action, state, true);
      }
      const latest = getAction(this.db, action.actionId) ?? action;
      if (latest.status !== "starting") settled.push(latest);
    }
    return settled;
  }

  /**
   * Notices an ssh-trap restart by its boot ID. Blocks are kept on its disk, so usually nothing is
   * missing; if its state was lost, every still-valid block it no longer holds is applied again
   * with its own action ID (an `action_reapplied` event each), or marked failed.
   */
  async sync(): Promise<SshSync> {
    const none: SshSync = { bootId: undefined, restarted: false, reapplied: [], lost: [] };
    const client = this.options.client;
    if (client === undefined) return none;
    let state: Awaited<ReturnType<SshTrapClient["state"]>>;
    try {
      state = await client.state();
    } catch {
      return none;
    }
    const previous = lastSshTrapBootId(this.db);
    const nowMs = this.now();
    if (previous === state.boot_id) return { ...none, bootId: state.boot_id };
    if (previous === undefined) {
      appendEvent(this.db, { type: "ssh_trap_boot_seen", data: { boot_id: state.boot_id } }, nowMs);
      return { ...none, bootId: state.boot_id };
    }
    const held = new Set(
      [...state.blocks, ...(state.lockdown === null ? [] : [state.lockdown])].map(
        (r) => r.action_id,
      ),
    );
    const missing = stillValid(this.db, nowMs).filter((a) => isSsh(a) && !held.has(a.actionId));
    appendEvent(
      this.db,
      {
        type: "ssh_trap_restarted",
        data: { boot_id: state.boot_id, previous_boot_id: previous, limits_lost: missing.length },
      },
      nowMs,
    );
    const reapplied: string[] = [];
    const lost: string[] = [];
    for (const action of missing) {
      const ok = await this.reapply(client, action);
      (ok ? reapplied : lost).push(action.actionId);
    }
    return { bootId: state.boot_id, restarted: true, reapplied, lost };
  }

  private send(client: SshTrapClient, action: ActionRecord): Promise<SshPutOutcome> {
    const request = {
      action_id: action.actionId,
      expires_at: new Date(action.expiresAtMs ?? 0).toISOString(),
    };
    return action.kind === "ssh_lockdown"
      ? client.lockdown(request)
      : client.block(action.target, request);
  }

  private async reapply(client: SshTrapClient, action: ActionRecord): Promise<boolean> {
    let problem: string;
    try {
      const outcome = await this.send(client, action);
      if (outcome.status !== "rejected" && outcome.state === "active") {
        appendEvent(
          this.db,
          {
            type: "action_reapplied",
            incidentId: action.incidentId,
            actionId: action.actionId,
            data: { kind: action.kind, target: action.target },
          },
          this.now(),
        );
        return true;
      }
      if (outcome.status !== "rejected" && outcome.state === "expired") {
        setActionStatus(this.db, action.actionId, "expired", this.now());
        return true;
      }
      problem =
        outcome.status === "rejected"
          ? `ssh-trap answered ${String(outcome.httpStatus)}: ${outcome.reason}`
          : `ssh-trap reports the action as ${outcome.state}`;
    } catch (error) {
      problem = errorText(error);
    }
    appendEvent(
      this.db,
      {
        type: "action_reapply_failed",
        incidentId: action.incidentId,
        actionId: action.actionId,
        data: { error: problem },
      },
      this.now(),
    );
    setActionStatus(this.db, action.actionId, "failed", this.now(), {
      error: `lost when the ssh-trap restarted: ${problem}`.slice(0, 200),
    });
    return false;
  }

  /** The outside call for a "starting" SSH limit. */
  private async call(action: ActionRecord): Promise<void> {
    const nowMs = this.now();
    if (action.expiresAtMs === null || action.expiresAtMs <= nowMs) {
      setActionStatus(this.db, action.actionId, "expired", nowMs, {
        error: "expired before it was applied",
      });
      return;
    }
    const client = this.options.client;
    if (client === undefined) {
      setActionStatus(this.db, action.actionId, "failed", nowMs, { error: NO_CLIENT });
      return;
    }
    this.inFlight.add(action.actionId);
    try {
      const outcome = await this.send(client, action);
      if (outcome.status !== "rejected") this.settle(action, outcome.state, false);
      else {
        const problem = `ssh-trap answered ${String(outcome.httpStatus)}: ${outcome.reason}`;
        if (outcome.httpStatus >= 400 && outcome.httpStatus < 500)
          setActionStatus(this.db, action.actionId, "failed", this.now(), { error: problem });
        else noteActionProblem(this.db, action.actionId, problem, this.now());
      }
    } catch (error) {
      noteActionProblem(this.db, action.actionId, errorText(error), this.now());
    } finally {
      this.inFlight.delete(action.actionId);
    }
  }

  private settle(action: ActionRecord, state: SshActionState, reconciled: boolean): void {
    const nowMs = this.now();
    switch (state) {
      case "active":
        setActionStatus(
          this.db,
          action.actionId,
          "done",
          nowMs,
          reconciled ? { eventType: "action_reconciled" } : {},
        );
        supersedeOlder(this.db, action, nowMs);
        return;
      case "expired":
      case "removed":
        setActionStatus(this.db, action.actionId, "expired", nowMs, {
          error: `the ssh-trap reports it ${state === "expired" ? "already expired" : "was removed early"}`,
        });
        return;
      case "replaced":
        setActionStatus(this.db, action.actionId, "superseded", nowMs, {
          error: "the ssh-trap reports a newer block replaced it",
        });
        return;
      case "unknown":
        noteActionProblem(this.db, action.actionId, "the ssh-trap does not know the action", nowMs);
    }
  }
}
