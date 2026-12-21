/**
 * Handlers for the incident workflow's events: Sentinel, the Analyst and Commander, and the
 * Responder. The payloads they read are listed in event-map.ts.
 */
import { maskText } from "./mask.js";
import { count, failActive, putLimit, removeLimit, setNodes, withIncident } from "./ops.js";
import { list, num, text, type Payload } from "./payload.js";
import { actionWords, changesShop, done, limitKey, targetOf, type Handled } from "./handler-kit.js";
import type { DashboardState, WireEvent } from "./types.js";

// ---- Incidents (Sentinel) -------------------------------------------------------------------

export function incidentOpened(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const subject = text(data, "subject");
  const triggerList = list(data, "triggers");
  let counted = count(state, "incidents");
  if (triggerList.some((t) => t.startsWith("ssh_"))) counted = count(counted, "sshIncidents");
  if (triggerList.includes("ssh_intrusion")) counted = count(counted, "sshIntrusions");
  const next = withIncident(counted, event, (incident) =>
    setNodes(
      {
        ...incident,
        openedAtMs: event.createdAtMs,
        subjectKind: text(data, "subject_kind"),
        subject: subject === null ? null : maskText(subject),
        triggers: list(data, "triggers"),
        firstSeenMs: num(data, "first_seen_ms"),
        windowMs: windowMsOf(data),
        lastSeenMs: laterOf(incident.lastSeenMs, num(data, "last_seen_ms")),
      },
      { sentinel: "done", analyst: "active" },
    ),
  );
  const triggers = list(data, "triggers").join(", ").replaceAll("_", " ");
  return done(
    next,
    `Sentinel opened incident ${String(event.incidentId)}${triggers === "" ? "" : `: ${triggers}`}`,
  );
}

/** Sentinel's window length from `window_seconds` (the API copies it from the incident's signals). */
function windowMsOf(data: Payload): number | null {
  const seconds = num(data, "window_seconds");
  return seconds === null || seconds <= 0 ? null : seconds * 1000;
}

/** `last_seen_ms` only grows, so a replay and a live view end on the same value. */
function laterOf(current: number | null, seen: number | null): number | null {
  if (seen === null) return current;
  return current === null ? seen : Math.max(current, seen);
}

export function incidentUpdated(state: DashboardState, event: WireEvent): Handled {
  const revision = num(event.data, "revision");
  const triggers = list(event.data, "triggers");
  const next = withIncident(state, event, (incident) =>
    setNodes(
      {
        ...incident,
        revision: revision ?? incident.revision + 1,
        triggers: triggers.length > 0 ? triggers : incident.triggers,
        lastSeenMs: laterOf(incident.lastSeenMs, num(event.data, "last_seen_ms")),
      },
      { sentinel: "done" },
    ),
  );
  return done(next, `Sentinel added evidence to incident ${String(event.incidentId)}`);
}

export function incidentStatus(state: DashboardState, event: WireEvent): Handled {
  const status = text(event.data, "status") ?? "open";
  const reason = text(event.data, "reason");
  const before = event.incidentId === null ? undefined : state.incidents[event.incidentId];
  let next = withIncident(state, event, (incident) => {
    const changed = { ...incident, status };
    if (status === "watching" || status === "acted")
      return setNodes(changed, { responder: "done" });
    if (status === "fix_requested") return setNodes(changed, { fixer: "active" });
    return changed;
  });
  if (status === "escalated" && before?.status !== "escalated") next = count(next, "escalations");
  return done(
    next,
    `Incident ${String(event.incidentId)} is now ${status.replaceAll("_", " ")}${reason === null ? "" : ` (${reason})`}`,
  );
}

export function incidentClosed(state: DashboardState, event: WireEvent): Handled {
  const next = withIncident(state, event, (incident) => ({
    ...incident,
    status: "closed",
    closedAtMs: event.createdAtMs,
    lastSeenMs: laterOf(incident.lastSeenMs, num(event.data, "last_seen_ms")),
  }));
  const reason = text(event.data, "reason");
  return done(
    next,
    `Incident ${String(event.incidentId)} closed${reason === null ? "" : ` (${reason})`}`,
  );
}

// ---- Analyst and Commander ------------------------------------------------------------------

export function decisionRecorded(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const verdict = text(data, "verdict");
  const finalAction = text(data, "final_action");
  const evidence = text(data, "evidence");
  const next = withIncident(count(state, "decisions"), event, (incident) =>
    setNodes(
      {
        ...incident,
        verdict,
        confidence: num(data, "confidence"),
        attackType: text(data, "attack_type"),
        evidence: evidence === null ? null : maskText(evidence),
        proposedAction: text(data, "proposed_action"),
        finalAction,
        finalDurationSeconds: num(data, "final_duration_seconds"),
        policyRules: list(data, "policy_rules"),
        reason: text(data, "reason"),
        notes: text(data, "notes"),
      },
      { analyst: "done", commander: "done", responder: "active" },
    ),
  );
  return done(
    next,
    `Decision on incident ${String(event.incidentId)}: ${(verdict ?? "unknown").replaceAll("_", " ")}, ${actionWords(finalAction)}`,
  );
}

export function modelCall(state: DashboardState, event: WireEvent): Handled {
  const agent = text(event.data, "agent");
  const units = num(event.data, "units") ?? 1;
  let next = count(state, "modelCalls", units);
  if (agent === "analyst") {
    next = withIncident(next, event, (i) => setNodes(i, { sentinel: "done", analyst: "active" }));
  } else if (agent === "commander") {
    next = withIncident(next, event, (i) => setNodes(i, { analyst: "done", commander: "active" }));
  }
  return done(next, `${agent ?? "An agent"} asked the model`);
}

export function workflowFailed(state: DashboardState, event: WireEvent): Handled {
  const attempts = num(event.data, "attempts");
  const problem = text(event.data, "problem");
  const next = withIncident(count(state, "workflowFailures"), event, failActive);
  return done(
    next,
    `Workflow for incident ${String(event.incidentId)} failed${attempts === null ? "" : ` (attempt ${String(attempts)})`}${problem === null ? "" : `: ${problem}`}`,
  );
}

// ---- Responder ------------------------------------------------------------------------------

export function actionStarting(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const expiresAtMs = num(data, "expires_at_ms");
  let next = withIncident(state, event, (i) => setNodes(i, { responder: "active" }));
  if (expiresAtMs !== null) {
    next = putLimit(next, {
      key: limitKey(event, data),
      kind: text(data, "kind") ?? "limit",
      target: targetOf(data),
      incidentId: event.incidentId,
      startedAtMs: event.createdAtMs,
      expiresAtMs,
      status: "starting",
    });
  }
  return done(next, `Responder starting: ${actionWords(text(data, "kind"))} on ${targetOf(data)}`);
}

export function actionDone(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const key = limitKey(event, data);
  const existing = state.limits[key];
  const expiresAtMs = num(data, "expires_at_ms") ?? existing?.expiresAtMs ?? null;
  const kind = text(data, "kind") ?? existing?.kind ?? null;
  // Only a slow_down or trap that took effect changes the shop; other kinds are not "applied".
  let counted = changesShop(kind) ? count(state, "actionsApplied") : state;
  if (kind === "ssh_block") counted = count(counted, "sshBlocks");
  if (kind === "ssh_lockdown") counted = count(counted, "sshLockdowns");
  let next = withIncident(counted, event, (i) => setNodes(i, { responder: "done" }));
  if (expiresAtMs !== null) {
    next = putLimit(next, {
      key,
      kind: kind ?? "limit",
      target: targetOf(data),
      incidentId: event.incidentId,
      startedAtMs: existing?.startedAtMs ?? event.createdAtMs,
      expiresAtMs,
      status: "active",
    });
  }
  return done(next, `Responder applied: ${actionWords(text(data, "kind"))} on ${targetOf(data)}`);
}

/** A decision recorded without touching the shop (watch, escalate, request_fix): never "applied". */
export function actionRecorded(state: DashboardState, event: WireEvent): Handled {
  const watched = text(event.data, "kind") === "watch" ? count(state, "watchDecisions") : state;
  const next = withIncident(watched, event, (i) => setNodes(i, { responder: "done" }));
  return done(next, `Responder recorded: ${actionWords(text(event.data, "kind"))}`);
}

export function actionFailed(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const next = withIncident(
    count(removeLimit(state, limitKey(event, data)), "actionsFailed"),
    event,
    (i) => setNodes(i, { responder: "failed" }),
  );
  const error = text(data, "error");
  return done(
    next,
    `Responder could not ${actionWords(text(data, "kind"))} on ${targetOf(data)}${error === null ? "" : `: ${error}`}`,
  );
}

export function actionExpired(state: DashboardState, event: WireEvent): Handled {
  const next = count(removeLimit(state, limitKey(event, event.data)), "limitsExpired");
  return done(
    next,
    `Limit expired: ${actionWords(text(event.data, "kind"))} on ${targetOf(event.data)}`,
  );
}

export function actionReconciled(state: DashboardState, event: WireEvent): Handled {
  const status = text(event.data, "status");
  if (status === "done") return actionDone(state, event);
  if (status === "failed") return actionFailed(state, event);
  if (status === "expired") return actionExpired(state, event);
  if (status === "superseded") return actionSuperseded(state, event);
  return done(state, `Responder checked an action against the shop: ${status ?? "no change"}`);
}

/** A newer action for the same visitor replaced this one: its limit leaves the screen. */
export function actionSuperseded(state: DashboardState, event: WireEvent): Handled {
  return done(
    removeLimit(state, limitKey(event, event.data)),
    `Limit replaced by a newer one: ${actionWords(text(event.data, "kind"))} on ${targetOf(event.data)}`,
  );
}

export function actionSkipped(state: DashboardState, event: WireEvent): Handled {
  const reason = text(event.data, "reason");
  const next = withIncident(state, event, (i) => setNodes(i, { responder: "done" }));
  return done(
    next,
    `Responder skipped: ${actionWords(text(event.data, "kind"))} on ${targetOf(event.data)}${reason === null ? "" : ` (${maskText(reason)})`}`,
  );
}

/** The shop did not answer; the action stays "starting" and is retried. */
export function actionUnreachable(state: DashboardState, event: WireEvent): Handled {
  const error = text(event.data, "error");
  return done(
    state,
    `Responder cannot reach the shop to ${actionWords(text(event.data, "kind"))} on ${targetOf(event.data)}, retrying${error === null ? "" : `: ${maskText(error)}`}`,
  );
}

export function actionReapplied(state: DashboardState, event: WireEvent): Handled {
  return done(
    state,
    `Limit applied again after the shop restarted: ${actionWords(text(event.data, "kind"))} on ${targetOf(event.data)}`,
  );
}

/** An `action_failed` for the same action follows and removes the limit. */
export function actionReapplyFailed(state: DashboardState, event: WireEvent): Handled {
  const error = text(event.data, "error");
  return done(
    state,
    `A limit could not be applied again after the shop restarted${error === null ? "" : `: ${maskText(error)}`}`,
  );
}

export function shopRestarted(state: DashboardState, event: WireEvent): Handled {
  const lost = num(event.data, "limits_lost") ?? 0;
  return done(
    state,
    `The demo shop restarted; ${String(lost)} limit(s) it had lost are being applied again`,
  );
}

export function decisionResumed(state: DashboardState, event: WireEvent): Handled {
  const next = withIncident(state, event, (i) => setNodes(i, { responder: "active" }));
  return done(
    next,
    `Carrying out the decision on incident ${String(event.incidentId)} recorded before the stop`,
  );
}
