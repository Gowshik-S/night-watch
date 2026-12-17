import { createHash } from "node:crypto";
import { isBlocking, type CommanderAction, type LimitKind } from "@night-watch/shared";
import {
  activeActionCount,
  dueToExpire,
  getAction,
  listActions,
  recordAction,
  setActionStatus,
  type ActionRecord,
} from "../db/actions.js";
import type { Db } from "../db/database.js";
import { requireDecision, type Decision } from "../db/decisions.js";
import {
  OPEN_STATUSES,
  requireIncident,
  setIncidentStatus,
  type Incident,
  type IncidentStatus,
} from "../db/incidents.js";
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
}

export interface ResponderOptions {
  /** Undefined when the internal limits API is not configured: limits then fail and are logged. */
  readonly client: LimitsClient | undefined;
  readonly maxTargets: number;
  readonly now?: () => number;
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
        applied = new Set((await client.list()).map((limit) => limit.action_id));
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
