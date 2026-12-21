import {
  isSshLimit,
  type ActionState,
  type CommanderAction,
  type LimitKind,
} from "@night-watch/shared";
import { limitKindOf } from "../commander/targets.js";
import {
  activeActionCount,
  dueToExpire,
  getAction,
  listActions,
  noteActionProblem,
  recordAction,
  recordLimit,
  setActionStatus,
  supersedeOlder,
  type ActionRecord,
  type ActionStatus,
} from "../db/actions.js";
import type { Db } from "../db/database.js";
import { decoyKeyIdsUsedBy } from "../db/decoy-keys.js";
import { latestDecisionId, requireDecision, type Decision } from "../db/decisions.js";
import { requireIncident, setIncidentStatus, type IncidentStatus } from "../db/incidents.js";
import type { DecoyKeyRotator, RotateResult } from "./decoy-rotator.js";
import type { LimitsClient } from "./limits-client.js";
import { ShopWatcher, errorText, type ShopSync } from "./shop-sync.js";
import type { SshResponder, SshSync } from "./ssh-responder.js";

export type { ShopSync } from "./shop-sync.js";

/** See action-id.ts; kept under this name for the shop limits. */
export { actionIdFor as actionId } from "./action-id.js";
import { actionIdFor as actionId } from "./action-id.js";

const STATUS_AFTER: Record<CommanderAction, IncidentStatus> = {
  watch: "watching",
  slow_down: "acted",
  trap: "acted",
  request_fix: "fix_requested",
  escalate: "escalated",
  block: "acted",
};

/** Statuses that mean the visitor is (or was) limited as the decision wanted. */
const APPLIED: readonly ActionStatus[] = ["done", "expired", "superseded", "skipped"];

export interface RespondResult {
  readonly decisionId: number;
  readonly action: CommanderAction;
  readonly actions: readonly {
    readonly actionId: string;
    readonly target: string;
    readonly status: ActionRecord["status"];
  }[];
  /** Phase 5: set when the decision replaced the decoy key. */
  readonly decoyKey?: RotateResult;
}

export interface ResponderOptions {
  /** Undefined when the internal limits API is not configured: limits then fail and are logged. */
  readonly client: LimitsClient | undefined;
  readonly now?: () => number;
  /** Phase 5: carries out `rotate_decoy_key` when the policy asks for it. */
  readonly decoyKeys?: DecoyKeyRotator | undefined;
  /**
   * Test only: runs after the shop answered a limit call and before that answer is recorded, the
   * most dangerous moment for a crash (the shop has the limit, Night Watch still says "starting").
   */
  readonly afterShopPut?: (() => void) | undefined;
  /** The SSH watch: carries out `block` decisions on the decoy SSH server. */
  readonly ssh?: SshResponder | undefined;
}

const NO_CLIENT = "internal limits API is not configured";

/** A definite refusal: the request itself was wrong, so sending it again can't help. */
function isDefinite(httpStatus: number): boolean {
  return httpStatus >= 400 && httpStatus < 500;
}

/**
 * Responder: plain code, no AI. Carries out final decisions on the demo shop, on the targets stored
 * with each decision. Each limit is recorded as "starting" before the call and settled after it:
 * "done", "expired" or "superseded" from the shop's answer, "failed" only on a definite 4xx. A
 * network error, a timeout or a 5xx leaves it "starting", and `reconcile` (run every tick) asks
 * the shop about it and retries until it is settled or its time has passed.
 */
export class Responder {
  private readonly now: () => number;
  /** Action IDs whose outside call is in flight, so `reconcile` doesn't send them twice. */
  private readonly inFlight = new Set<string>();
  private readonly watcher: ShopWatcher;

  constructor(
    private readonly db: Db,
    private readonly options: ResponderOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.watcher = new ShopWatcher(db, options.client, this.now);
  }

  /**
   * Applies one decision to the targets stored with it. Safe to run again: an action already
   * recorded is not sent again here (one left "starting" is `reconcile`'s to settle).
   */
  async respond(decisionId: number): Promise<RespondResult> {
    const decision = requireDecision(this.db, decisionId);
    if (decision.finalAction === "block") return this.respondSsh(decision);
    const limit = limitKindOf(decision.finalAction, decision.finalDurationSeconds);
    const results: RespondResult["actions"][number][] = [];
    for (const target of decision.targets) {
      const action = await this.applyOne(decision, limit, target);
      results.push({ actionId: action.actionId, target, status: action.status });
    }
    this.settleIncident(decision.id);
    // Phase 5: one rotation per incident and key used (its action ID), so running this again
    // changes nothing, while a new key used later in the same incident is replaced too.
    const rotator = this.options.decoyKeys;
    if (rotator !== undefined && decision.policyRules.includes("decoy_key_rotates")) {
      const incident = requireIncident(this.db, decision.incidentId);
      const used = decoyKeyIdsUsedBy(this.db, incident.subject);
      const decoyKey =
        used.length === 0
          ? await rotator.rotateFor(decision.incidentId)
          : await rotator.rotateFor(decision.incidentId, used);
      if (decoyKey !== undefined)
        return { decisionId, action: decision.finalAction, actions: results, decoyKey };
    }
    return { decisionId, action: decision.finalAction, actions: results };
  }

  /**
   * Settles actions left "starting" (by a crash, a network error, a timeout or a 5xx): asks the shop
   * what it knows about each action ID, records what it says, and sends the limit again when the
   * shop never got it. Stops at the first unreachable answer and leaves the rest for the next tick.
   */
  async reconcile(): Promise<ActionRecord[]> {
    const starting = listActions(this.db, { status: "starting" }).filter(
      (action) => !isSshLimit(action.kind) && !this.inFlight.has(action.actionId),
    );
    const client = this.options.client;
    const settled: ActionRecord[] = [];
    for (const action of starting) {
      if (client === undefined) await this.call(action);
      else {
        let state: ActionState;
        try {
          state = (await client.byAction(action.actionId)).state;
        } catch (error) {
          noteActionProblem(this.db, action.actionId, errorText(error), this.now());
          break;
        }
        if (state === "unknown") await this.call(action);
        else this.settleFromShop(action, state, true);
      }
      const latest = getAction(this.db, action.actionId) ?? action;
      if (latest.status !== "starting") settled.push(latest);
    }
    if (this.options.ssh !== undefined) settled.push(...(await this.options.ssh.reconcile()));
    for (const decisionId of new Set(settled.map((a) => a.decisionId)))
      this.settleIncident(decisionId);
    return settled;
  }

  /** Re-applies still-valid limits when the demo shop restarted (see `ShopWatcher.sync`). */
  syncShop(): Promise<ShopSync> {
    return this.watcher.sync();
  }

  /** Puts lost blocks back when the ssh-trap restarted (see `SshResponder.sync`). */
  async syncSsh(): Promise<SshSync | undefined> {
    return this.options.ssh?.sync();
  }

  /** A `block` decision: blocks (and a lockdown) at the decoy SSH server. */
  private async respondSsh(decision: Decision): Promise<RespondResult> {
    const ssh = this.options.ssh;
    let actions: ActionRecord[];
    if (ssh === undefined) {
      const nowMs = this.now();
      actions = decision.targets.map(
        (target) =>
          recordAction(
            this.db,
            {
              actionId: actionId(decision.incidentId, "ssh_block", target, decision.id),
              decisionId: decision.id,
              incidentId: decision.incidentId,
              kind: target === "*" ? "ssh_lockdown" : "ssh_block",
              target,
              // Not applied: the incident is escalated (see settleIncident).
              status: "recorded",
              expiresAtMs: null,
              error: "the SSH watch is not configured",
            },
            nowMs,
          ).action,
      );
    } else actions = await ssh.apply(decision);
    this.settleIncident(decision.id);
    return {
      decisionId: decision.id,
      action: decision.finalAction,
      actions: actions.map((a) => ({ actionId: a.actionId, target: a.target, status: a.status })),
    };
  }

  /**
   * Records an "expired" event for every applied limit whose time has passed (the shop removes the
   * limit itself), and closes incidents whose limits have all expired. Returns the action IDs.
   */
  recordExpired(): string[] {
    const nowMs = this.now();
    const due = dueToExpire(this.db, nowMs);
    for (const action of due) setActionStatus(this.db, action.actionId, "expired", nowMs);
    for (const incidentId of new Set(due.map((a) => a.incidentId))) {
      const incident = requireIncident(this.db, incidentId);
      if (incident.status === "acted" && activeActionCount(this.db, incidentId) === 0)
        setIncidentStatus(this.db, incidentId, "closed", "every limit expired", nowMs);
    }
    return due.map((a) => a.actionId);
  }

  private async applyOne(
    decision: Decision,
    limit: LimitKind | undefined,
    target: string,
  ): Promise<ActionRecord> {
    const nowMs = this.now();
    const base = { decisionId: decision.id, incidentId: decision.incidentId, target };
    if (limit === undefined) {
      const { action } = recordAction(
        this.db,
        {
          ...base,
          actionId: actionId(decision.incidentId, decision.finalAction, target, decision.id),
          kind: decision.finalAction,
          status: "recorded",
          expiresAtMs: null,
        },
        nowMs,
      );
      return action;
    }
    const { action, created } = recordLimit(
      this.db,
      {
        ...base,
        actionId: actionId(decision.incidentId, limit, target, decision.id),
        kind: limit,
        expiresAtMs: nowMs + decision.finalDurationSeconds * 1000,
      },
      nowMs,
    );
    if (!created || action.status !== "starting") return action;
    await this.call(action);
    return getAction(this.db, action.actionId) ?? action;
  }

  /** The outside call for a "starting" action. */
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
      const outcome = await client.put(action.target, {
        action_id: action.actionId,
        kind: action.kind as LimitKind,
        expires_at: new Date(action.expiresAtMs).toISOString(),
      });
      this.options.afterShopPut?.();
      if (outcome.status !== "rejected") this.settleFromShop(action, outcome.state, false);
      else {
        const problem = `shop answered ${String(outcome.httpStatus)}: ${outcome.reason}`;
        if (isDefinite(outcome.httpStatus))
          setActionStatus(this.db, action.actionId, "failed", this.now(), { error: problem });
        else noteActionProblem(this.db, action.actionId, problem, this.now());
      }
    } catch (error) {
      // Unreachable or timed out: the shop may or may not have the limit. Ask again next tick.
      noteActionProblem(this.db, action.actionId, errorText(error), this.now());
    } finally {
      this.inFlight.delete(action.actionId);
    }
  }

  /** Records what the shop says about an action it knows. */
  private settleFromShop(action: ActionRecord, state: ActionState, reconciled: boolean): void {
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
        setActionStatus(this.db, action.actionId, "expired", nowMs, {
          error: "the shop reports it already expired",
        });
        return;
      case "replaced":
        setActionStatus(this.db, action.actionId, "superseded", nowMs, {
          error: "the shop reports a newer limit replaced it",
        });
        return;
      case "removed":
        setActionStatus(this.db, action.actionId, "expired", nowMs, {
          error: "the shop reports it was removed early",
        });
        return;
      case "unknown":
        noteActionProblem(this.db, action.actionId, "the shop does not know the action", nowMs);
    }
  }

  /**
   * Moves the incident on once every action of its newest decision is settled: to the status the
   * action calls for, or to escalated when no limit at all could be applied.
   */
  private settleIncident(decisionId: number): void {
    const decision = requireDecision(this.db, decisionId);
    const incident = requireIncident(this.db, decision.incidentId);
    if (incident.status === "closed") return;
    if (latestDecisionId(this.db, incident.id) !== decision.id) return;
    const actions = listActions(this.db, { decisionId });
    if (actions.length < decision.targets.length || actions.some((a) => a.status === "starting"))
      return;
    const limiting =
      decision.finalAction === "block" ||
      limitKindOf(decision.finalAction, decision.finalDurationSeconds) !== undefined;
    const lost = limiting && !actions.some((a) => APPLIED.includes(a.status));
    const next: IncidentStatus = lost ? "escalated" : STATUS_AFTER[decision.finalAction];
    if (next === incident.status) return;
    const why = lost
      ? "the limit could not be applied"
      : `decision ${String(decision.id)}: ${decision.finalAction}`;
    setIncidentStatus(this.db, incident.id, next, why, this.now());
  }
}
