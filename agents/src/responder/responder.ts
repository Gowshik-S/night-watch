import { createHash } from "node:crypto";
import { isBlocking, type CommanderAction, type LimitKind } from "@night-watch/shared";
import {
  activeActionCount,
  dueToExpire,
  getAction,
  listActions,
  recordAction,
  setActionStatus,
  stillValid,
  type ActionRecord,
} from "../db/actions.js";
import type { Db } from "../db/database.js";
import { requireDecision, type Decision } from "../db/decisions.js";
import { appendEvent, lastShopBootId } from "../db/events.js";
import {
  OPEN_STATUSES,
  requireIncident,
  setIncidentStatus,
  type Incident,
  type IncidentStatus,
} from "../db/incidents.js";
import type { DecoyKeyRotator, RotateResult } from "./decoy-rotator.js";
import type { LimitsClient } from "./limits-client.js";

/**
 * Deterministic action ID from (incident, action, subject, decision sequence number): the same
 * decision always produces the same IDs, so applying it again is a no-op here and in the shop.
 */
export function actionId(
  incidentId: number,
  action: CommanderAction,
  subject: string,
  decisionSeq: number,
): string {
  const digest = createHash("sha256")
    .update(`${String(incidentId)}|${action}|${subject}|${String(decisionSeq)}`, "utf8")
    .digest("hex");
  return `nw-${digest.slice(0, 40)}`;
}

/** Who an action applies to: the visitor, or the busiest visitors behind an address. */
export function targetsFor(
  incident: Pick<Incident, "subjectKind" | "subject" | "visitorIds">,
  action: CommanderAction,
  maxTargets: number,
): string[] {
  if (!isBlocking(action) || incident.subjectKind === "visitor") return [incident.subject];
  return incident.visitorIds.slice(0, maxTargets);
}

const STATUS_AFTER: Record<CommanderAction, IncidentStatus> = {
  watch: "watching",
  slow_down: "acted",
  trap: "acted",
  request_fix: "fix_requested",
  escalate: "escalated",
};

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

/** What `syncShop` found. */
export interface ShopSync {
  /** The shop's boot ID now, or undefined when it couldn't be asked. */
  readonly bootId: string | undefined;
  readonly restarted: boolean;
  /** Action IDs applied again after a restart. */
  readonly reapplied: readonly string[];
  /** Action IDs that could not be applied again (now marked failed). */
  readonly lost: readonly string[];
}

export interface ResponderOptions {
  /** Undefined when the internal limits API is not configured: limits then fail and are logged. */
  readonly client: LimitsClient | undefined;
  readonly maxTargets: number;
  readonly now?: () => number;
  /** Phase 5: carries out `rotate_decoy_key` when the policy asks for it. */
  readonly decoyKeys?: DecoyKeyRotator | undefined;
}

const NO_CLIENT = "internal limits API is not configured";

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/**
 * Responder: plain code, no AI. Carries out final decisions on the demo shop. Each limit is
 * recorded as "starting" before the call and "done" or "failed" after it; on start-up,
 * `reconcile` settles "starting" rows by reading the shop's limits.
 */
export class Responder {
  private readonly now: () => number;

  constructor(
    private readonly db: Db,
    private readonly options: ResponderOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  /** Applies one decision. Safe to run again: actions already settled are skipped. */
  async respond(decisionId: number): Promise<RespondResult> {
    const decision = requireDecision(this.db, decisionId);
    const incident = requireIncident(this.db, decision.incidentId);
    const results: RespondResult["actions"][number][] = [];
    for (const target of targetsFor(incident, decision.finalAction, this.options.maxTargets)) {
      const action = await this.applyOne(decision, target);
      results.push({ actionId: action.actionId, target, status: action.status });
    }
    this.settleIncident(incident, decision, results);
    const rotator = this.options.decoyKeys;
    if (rotator !== undefined && decision.policyRules.includes("decoy_key_rotates")) {
      const decoyKey = await rotator.rotateFor(incident.id);
      return { decisionId, action: decision.finalAction, actions: results, decoyKey };
    }
    return { decisionId, action: decision.finalAction, actions: results };
  }

  /** Settles actions left "starting" by a crash: done if the shop has the limit, else retried. */
  async reconcile(): Promise<ActionRecord[]> {
    const starting = listActions(this.db, { status: "starting" });
    if (starting.length === 0) return [];
    const client = this.options.client;
    let applied = new Set<string>();
    if (client !== undefined) {
      try {
        applied = new Set((await client.list()).limits.map((limit) => limit.action_id));
      } catch {
        // The shop is unreachable: leave the rows "starting" for the next try.
        return [];
      }
    }
    const settled: ActionRecord[] = [];
    for (const action of starting) {
      if (applied.has(action.actionId))
        setActionStatus(this.db, action.actionId, "done", this.now(), {
          eventType: "action_reconciled",
        });
      else await this.call(action);
      settled.push(getAction(this.db, action.actionId) ?? action);
    }
    return settled;
  }

  /**
   * Checks the demo shop's boot ID. The shop keeps limits in memory, so a new boot ID means every
   * limit was lost: each still-valid limit the shop no longer holds is applied again with its own
   * action_id (a `shop_restarted` event, then `action_reapplied` per limit). A limit that can't be
   * applied again is marked failed. Safe to call on every tick.
   */
  async syncShop(): Promise<ShopSync> {
    const none: ShopSync = { bootId: undefined, restarted: false, reapplied: [], lost: [] };
    const client = this.options.client;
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
    const missing = stillValid(this.db, nowMs).filter((action) => !held.has(action.actionId));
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

  private async applyOne(decision: Decision, target: string): Promise<ActionRecord> {
    const kind = decision.finalAction;
    const nowMs = this.now();
    const blocking = isBlocking(kind);
    const { action } = recordAction(
      this.db,
      {
        actionId: actionId(decision.incidentId, kind, target, decision.id),
        decisionId: decision.id,
        incidentId: decision.incidentId,
        kind,
        target,
        status: blocking ? "starting" : "recorded",
        expiresAtMs: blocking ? nowMs + decision.finalDurationSeconds * 1000 : null,
      },
      nowMs,
    );
    if (action.status !== "starting") return action;
    await this.call(action);
    return getAction(this.db, action.actionId) ?? action;
  }

  /** The outside call for a "starting" action, then "done", "failed" or "expired". */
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
    try {
      const outcome = await client.put(action.target, {
        action_id: action.actionId,
        kind: action.kind as LimitKind,
        expires_at: new Date(action.expiresAtMs).toISOString(),
      });
      if (outcome.status === "rejected")
        setActionStatus(this.db, action.actionId, "failed", this.now(), {
          error: `shop answered ${String(outcome.httpStatus)}: ${outcome.reason}`,
        });
      else if (outcome.state === "expired")
        setActionStatus(this.db, action.actionId, "expired", this.now(), {
          error: "the shop reports it already expired",
        });
      else setActionStatus(this.db, action.actionId, "done", this.now());
    } catch (error) {
      setActionStatus(this.db, action.actionId, "failed", this.now(), { error: errorText(error) });
    }
  }

  private settleIncident(
    incident: Incident,
    decision: Decision,
    results: RespondResult["actions"],
  ): void {
    const current = requireIncident(this.db, incident.id);
    if (!OPEN_STATUSES.includes(current.status)) return;
    const blocked = isBlocking(decision.finalAction);
    const anyApplied = results.some((r) => r.status === "done" || r.status === "expired");
    const next: IncidentStatus =
      blocked && !anyApplied ? "escalated" : STATUS_AFTER[decision.finalAction];
    if (next === current.status) return;
    const why =
      blocked && !anyApplied
        ? "the limit could not be applied"
        : `decision ${String(decision.id)}: ${decision.finalAction}`;
    setIncidentStatus(this.db, incident.id, next, why, this.now());
  }
}
