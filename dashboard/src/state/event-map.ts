/**
 * THE mapping from event kind (the `events.type` column) to screen state. One entry per kind:
 *
 * - `emitted`: "now" if the agents emit it today, "expected" if the main line is going to emit it.
 * - `payload`: the `events.data` JSON shape the dashboard reads (every field is optional unless the
 *   shape says "required"; a missing optional field just shows less). `incident_id` and `action_id`
 *   are the events table's own columns, not payload fields.
 * - `screen`: what the event changes on the screen.
 * - `handle`: the pure update. It returns `null` when a required field is missing; the event then
 *   goes to the "other activity" feed instead. A kind not in this table goes there too, so a new
 *   kind never crashes the screen.
 *
 * The read-only API adds the immutable decision fields to `decision_recorded` and the incident's
 * subject to `incident_opened` when the agents do not send them (see server/enrich.ts), and masks
 * every string. Emitting these fields directly is fine: fields already present are kept.
 */
import { maskText } from "./mask.js";
import {
  count,
  failActive,
  putLimit,
  removeLimit,
  setNodes,
  withFix,
  withIncident,
} from "./ops.js";
import { bool, firstText, list, num, text, type Payload } from "./payload.js";
import type { DashboardState, GateStatus, JudgeCheck, NodeId, WireEvent } from "./types.js";

export interface Handled {
  readonly state: DashboardState;
  /** One plain-words line for the activity feed. */
  readonly text: string;
}

export interface EventSpec {
  readonly emitted: "now" | "expected";
  readonly payload: string;
  readonly screen: string;
  readonly handle: (state: DashboardState, event: WireEvent) => Handled | null;
}

const done = (state: DashboardState, line: string): Handled => ({ state, text: maskText(line) });

/** Which pipeline node runs each workflow step (crash and resume events name steps). */
const STEP_NODES: Readonly<Record<string, NodeId>> = {
  sentinel: "sentinel",
  analyse: "analyst",
  analyst: "analyst",
  decide: "commander",
  commander: "commander",
  respond: "responder",
  responder: "responder",
  fix: "fixer",
  fixer: "fixer",
  tirion: "fixer",
  judge: "judge",
  sonar: "judge",
  pr: "pr",
  report: "reporter",
  reporter: "reporter",
};

export function stepNode(step: string | null): NodeId | null {
  return step === null ? null : (STEP_NODES[step.toLowerCase()] ?? null);
}

const ACTION_WORDS: Readonly<Record<string, string>> = {
  watch: "watch",
  slow_down: "slow down",
  trap: "trap",
  request_fix: "request a fix",
  escalate: "escalate to a person",
};

export function actionWords(action: string | null): string {
  if (action === null) return "act";
  return ACTION_WORDS[action] ?? action.replaceAll("_", " ");
}

const GATE_STATUSES: readonly GateStatus[] = ["passed", "failed", "pending"];

function limitKey(event: WireEvent, data: Payload): string {
  return event.actionId ?? `${text(data, "kind") ?? "limit"}:${text(data, "target") ?? "?"}`;
}

function targetOf(data: Payload): string {
  return maskText(text(data, "target") ?? "unknown target");
}

// ---- Incidents (Sentinel) -------------------------------------------------------------------

function incidentOpened(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const subject = text(data, "subject");
  const next = withIncident(count(state, "incidents"), event, (incident) =>
    setNodes(
      {
        ...incident,
        openedAtMs: event.createdAtMs,
        subjectKind: text(data, "subject_kind"),
        subject: subject === null ? null : maskText(subject),
        triggers: list(data, "triggers"),
        firstSeenMs: num(data, "first_seen_ms"),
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

function incidentUpdated(state: DashboardState, event: WireEvent): Handled {
  const revision = num(event.data, "revision");
  const triggers = list(event.data, "triggers");
  const next = withIncident(state, event, (incident) =>
    setNodes(
      {
        ...incident,
        revision: revision ?? incident.revision + 1,
        triggers: triggers.length > 0 ? triggers : incident.triggers,
      },
      { sentinel: "done" },
    ),
  );
  return done(next, `Sentinel added evidence to incident ${String(event.incidentId)}`);
}

function incidentStatus(state: DashboardState, event: WireEvent): Handled {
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

function incidentClosed(state: DashboardState, event: WireEvent): Handled {
  const next = withIncident(state, event, (incident) => ({
    ...incident,
    status: "closed",
    closedAtMs: event.createdAtMs,
  }));
  const reason = text(event.data, "reason");
  return done(
    next,
    `Incident ${String(event.incidentId)} closed${reason === null ? "" : ` (${reason})`}`,
  );
}

// ---- Analyst and Commander ------------------------------------------------------------------

function decisionRecorded(state: DashboardState, event: WireEvent): Handled {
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

function modelCall(state: DashboardState, event: WireEvent): Handled {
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

function workflowFailed(state: DashboardState, event: WireEvent): Handled {
  const attempts = num(event.data, "attempts");
  const problem = text(event.data, "problem");
  const next = withIncident(count(state, "workflowFailures"), event, failActive);
  return done(
    next,
    `Workflow for incident ${String(event.incidentId)} failed${attempts === null ? "" : ` (attempt ${String(attempts)})`}${problem === null ? "" : `: ${problem}`}`,
  );
}

// ---- Responder ------------------------------------------------------------------------------

function actionStarting(state: DashboardState, event: WireEvent): Handled {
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

function actionDone(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const key = limitKey(event, data);
  const existing = state.limits[key];
  const expiresAtMs = num(data, "expires_at_ms") ?? existing?.expiresAtMs ?? null;
  let next = withIncident(count(state, "actionsApplied"), event, (i) =>
    setNodes(i, { responder: "done" }),
  );
  if (expiresAtMs !== null) {
    next = putLimit(next, {
      key,
      kind: text(data, "kind") ?? existing?.kind ?? "limit",
      target: targetOf(data),
      incidentId: event.incidentId,
      startedAtMs: existing?.startedAtMs ?? event.createdAtMs,
      expiresAtMs,
      status: "active",
    });
  }
  return done(next, `Responder applied: ${actionWords(text(data, "kind"))} on ${targetOf(data)}`);
}

function actionRecorded(state: DashboardState, event: WireEvent): Handled {
  const next = withIncident(count(state, "actionsApplied"), event, (i) =>
    setNodes(i, { responder: "done" }),
  );
  return done(next, `Responder recorded: ${actionWords(text(event.data, "kind"))}`);
}

function actionFailed(state: DashboardState, event: WireEvent): Handled {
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

function actionExpired(state: DashboardState, event: WireEvent): Handled {
  const next = count(removeLimit(state, limitKey(event, event.data)), "limitsExpired");
  return done(
    next,
    `Limit expired: ${actionWords(text(event.data, "kind"))} on ${targetOf(event.data)}`,
  );
}

function actionReconciled(state: DashboardState, event: WireEvent): Handled {
  const status = text(event.data, "status");
  if (status === "done") return actionDone(state, event);
  if (status === "failed") return actionFailed(state, event);
  if (status === "expired") return actionExpired(state, event);
  return done(state, `Responder checked an action against the shop: ${status ?? "no change"}`);
}

// ---- Crash and resume -----------------------------------------------------------------------

function processStarted(state: DashboardState, event: WireEvent): Handled {
  const version = text(event.data, "version");
  return done(
    count(state, "processStarts"),
    `Night Watch started${version === null ? "" : ` (version ${version})`}`,
  );
}

function processStoppedDetected(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const step = text(data, "step");
  const next: DashboardState = {
    ...count(state, "crashes"),
    crash: {
      phase: "stopped",
      step,
      stepIndex: num(data, "step_index"),
      totalSteps: num(data, "total_steps"),
      incidentId: event.incidentId ?? num(data, "incident_id"),
      stoppedAtMs: num(data, "stopped_at_ms") ?? event.createdAtMs,
      resumedAtMs: null,
    },
  };
  return done(next, `Night Watch found it had stopped${step === null ? "" : ` at step ${step}`}`);
}

function incidentResumed(state: DashboardState, event: WireEvent): Handled {
  const data = event.data;
  const step = text(data, "step") ?? state.crash?.step ?? null;
  const node = stepNode(step);
  let next: DashboardState = {
    ...count(state, "resumes"),
    crash: {
      phase: "resumed",
      step,
      stepIndex: num(data, "step_index") ?? state.crash?.stepIndex ?? null,
      totalSteps: num(data, "total_steps") ?? state.crash?.totalSteps ?? null,
      incidentId: event.incidentId ?? num(data, "incident_id"),
      stoppedAtMs: state.crash?.stoppedAtMs ?? event.createdAtMs,
      resumedAtMs: event.createdAtMs,
    },
  };
  if (node !== null) next = withIncident(next, event, (i) => setNodes(i, { [node]: "active" }));
  return done(
    next,
    `Incident ${String(event.incidentId)} picked up again${step === null ? "" : ` from step ${step}`}`,
  );
}

// ---- Trap and decoys ------------------------------------------------------------------------

function decoyHit(state: DashboardState, event: WireEvent): Handled {
  const visitor = text(event.data, "visitor");
  return done(
    count(state, "decoyHits"),
    `Decoy key used${visitor === null ? "" : ` by ${maskText(visitor)}`}`,
  );
}

function decoyKeyRotated(state: DashboardState): Handled {
  return done(count(state, "decoyKeyRotations"), "Decoy key rotated");
}

function visitorTrapped(state: DashboardState, event: WireEvent): Handled | null {
  const data = event.data;
  const visitor = text(data, "visitor");
  const expiresAtMs = num(data, "expires_at_ms");
  if (visitor === null || expiresAtMs === null) return null;
  const next = putLimit(count(state, "trapsSet"), {
    key: `trap:${event.actionId ?? visitor}`,
    kind: "trap",
    target: maskText(visitor),
    incidentId: event.incidentId,
    startedAtMs: event.createdAtMs,
    expiresAtMs,
    status: "active",
  });
  return done(next, `Visitor ${maskText(visitor)} is in the trap`);
}

function trapExpired(state: DashboardState, event: WireEvent): Handled | null {
  const visitor = text(event.data, "visitor");
  if (visitor === null && event.actionId === null) return null;
  const key = `trap:${event.actionId ?? visitor ?? ""}`;
  return done(
    count(removeLimit(state, key), "limitsExpired"),
    `Trap expired${visitor === null ? "" : ` for ${maskText(visitor)}`}`,
  );
}

// ---- Fixer (Tirion), Judge, SonarQube, pull request ------------------------------------------

function fixRequested(state: DashboardState, event: WireEvent): Handled {
  const weakness = text(event.data, "weakness");
  const next = withFix(count(state, "fixesRequested"), event, (fix, incident) =>
    setNodes(
      {
        ...incident,
        fix: {
          ...fix,
          status: "requested",
          weakness: weakness ?? fix.weakness,
          endpoint: text(event.data, "endpoint") ?? fix.endpoint,
        },
      },
      { fixer: "active" },
    ),
  );
  return done(next, `Fix requested${weakness === null ? "" : `: ${weakness}`}`);
}

function fixStarted(state: DashboardState, event: WireEvent): Handled {
  const branch = text(event.data, "branch");
  const next = withFix(state, event, (fix, incident) =>
    setNodes(
      { ...incident, fix: { ...fix, status: "running", branch: branch ?? fix.branch } },
      { fixer: "active" },
    ),
  );
  return done(next, `Tirion started the fix${branch === null ? "" : ` on ${branch}`}`);
}

function tirionRunFinished(state: DashboardState, event: WireEvent): Handled | null {
  const ok = bool(event.data, "ok");
  if (ok === null) return null;
  const summary = text(event.data, "summary");
  const next = withFix(state, event, (fix, incident) =>
    setNodes(
      {
        ...incident,
        fix: {
          ...fix,
          status: ok ? "checking" : "failed",
          tirionSummary: summary ?? fix.tirionSummary,
          failure: ok ? fix.failure : (summary ?? "Tirion did not finish the fix"),
        },
      },
      ok ? { fixer: "done", judge: "active" } : { fixer: "failed" },
    ),
  );
  return done(next, ok ? "Tirion finished the fix" : "Tirion could not finish the fix");
}

function judgeCheck(state: DashboardState, event: WireEvent): Handled | null {
  const name = firstText(event.data, ["check", "name"]);
  const passed = bool(event.data, "passed");
  if (name === null || passed === null) return null;
  const check: JudgeCheck = { name, passed, detail: text(event.data, "detail") };
  const next = withFix(state, event, (fix, incident) => {
    const checks = [...fix.checks.filter((c) => c.name !== name), check];
    const judge = checks.some((c) => !c.passed) ? "failed" : "active";
    return setNodes({ ...incident, fix: { ...fix, status: "checking", checks } }, { judge });
  });
  return done(next, `Judge check ${passed ? "passed" : "failed"}: ${name}`);
}

function sonarGate(state: DashboardState, event: WireEvent): Handled | null {
  const raw = text(event.data, "status");
  const status = GATE_STATUSES.find((s) => s === raw);
  if (status === undefined) return null;
  const next = withFix(state, event, (fix, incident) => {
    const changed = {
      ...incident,
      fix: { ...fix, sonarGate: status, sonarUrl: text(event.data, "url") ?? fix.sonarUrl },
    };
    return status === "failed" ? setNodes(changed, { judge: "failed" }) : changed;
  });
  return done(next, `SonarQube quality gate: ${status}`);
}

/** Only web links are shown as links; anything else is dropped. */
export function safeUrl(value: string | null): string | null {
  return value !== null && /^https:\/\/[^\s"'<>]+$/.test(value) ? value : null;
}

function prOpened(state: DashboardState, event: WireEvent): Handled {
  const url = safeUrl(text(event.data, "url"));
  const next = withFix(count(state, "prsOpened"), event, (fix, incident) =>
    setNodes(
      {
        ...incident,
        fix: {
          ...fix,
          status: "pr_opened",
          prUrl: url ?? fix.prUrl,
          branch: text(event.data, "branch") ?? fix.branch,
        },
      },
      { fixer: "done", judge: "done", pr: "done" },
    ),
  );
  return done(next, "Pull request opened for review");
}

function fixFailed(state: DashboardState, event: WireEvent): Handled {
  const reason = text(event.data, "reason");
  const node = stepNode(text(event.data, "stage")) ?? "fixer";
  const next = withFix(count(state, "fixesFailed"), event, (fix, incident) =>
    setNodes(
      { ...incident, fix: { ...fix, status: "failed", failure: reason ?? "the fix failed" } },
      { [node]: "failed" },
    ),
  );
  return done(next, `Fix failed${reason === null ? "" : `: ${reason}`}`);
}

// ---- Reporter -------------------------------------------------------------------------------

function reportWritten(state: DashboardState, event: WireEvent): Handled {
  const next: DashboardState = {
    ...count(state, "reportsWritten"),
    reporter: "done",
    report: {
      nightId: text(event.data, "night_id"),
      path: text(event.data, "path"),
      writtenAtMs: event.createdAtMs,
      delivered: null,
      channel: null,
      costSavedUsd: num(event.data, "cost_saved_usd"),
    },
  };
  return done(next, "Morning report written");
}

function reportDelivered(state: DashboardState, event: WireEvent): Handled {
  const ok = bool(event.data, "ok") ?? true;
  const channel = text(event.data, "channel");
  const report = state.report ?? {
    nightId: null,
    path: null,
    writtenAtMs: event.createdAtMs,
    delivered: null,
    channel: null,
    costSavedUsd: null,
  };
  const next: DashboardState = {
    ...state,
    reporter: ok ? "done" : "failed",
    report: { ...report, delivered: ok, channel },
  };
  return done(
    next,
    `Morning report ${ok ? "delivered" : "not delivered"}${channel === null ? "" : ` (${channel})`}`,
  );
}

// ---- The table ------------------------------------------------------------------------------

export const EVENT_MAP: Readonly<Record<string, EventSpec>> = {
  incident_opened: {
    emitted: "now",
    payload:
      "{ triggers: string[], subject_kind: 'visitor'|'address', subject?: string, address?: string, first_seen_ms?: number }",
    screen: "New incident; Sentinel done, Analyst active; incident counter",
    handle: incidentOpened,
  },
  incident_updated: {
    emitted: "now",
    payload: "{ revision: number, triggers: string[] }",
    screen: "Incident revision and triggers; Sentinel done",
    handle: incidentUpdated,
  },
  incident_status: {
    emitted: "now",
    payload: "{ status: 'open'|'watching'|'acted'|'escalated'|'fix_requested', reason: string }",
    screen:
      "Incident status; watching/acted: Responder done; fix_requested: Fixer active; escalated: needs you",
    handle: incidentStatus,
  },
  incident_closed: {
    emitted: "now",
    payload: "{ status: 'closed', reason: string }",
    screen: "Incident closed",
    handle: incidentClosed,
  },
  decision_recorded: {
    emitted: "now",
    payload:
      "{ decision_id: number, verdict: 'attack'|'real_rush'|'unclear', final_action: string, policy_rules: string[], confidence?: number, attack_type?: string|null, evidence?: string, proposed_action?: string, final_duration_seconds?: number, reason?: string, notes?: string }",
    screen:
      "Verdict, confidence, evidence, action, policy override; Analyst and Commander done, Responder active",
    handle: decisionRecorded,
  },
  model_call: {
    emitted: "now",
    payload: "{ agent: 'analyst'|'commander', units: number }",
    screen: "Model call counter; the calling agent's node active",
    handle: modelCall,
  },
  workflow_failed: {
    emitted: "now",
    payload: "{ attempts: number, problem: string }",
    screen: "The active node turns red; failure counter",
    handle: workflowFailed,
  },
  action_starting: {
    emitted: "now",
    payload: "{ kind: string, target: string, expires_at_ms: number|null }",
    screen: "Responder active; limit appears (starting) when it has an expiry",
    handle: actionStarting,
  },
  action_done: {
    emitted: "now",
    payload: "{ kind: string, target: string, status: 'done', expires_at_ms?: number }",
    screen: "Responder done; limit active with countdown",
    handle: actionDone,
  },
  action_recorded: {
    emitted: "now",
    payload:
      "{ kind: 'watch'|'request_fix'|'escalate', target: string, expires_at_ms: number|null }",
    screen: "Responder done (nothing applied to the shop)",
    handle: actionRecorded,
  },
  action_failed: {
    emitted: "now",
    payload: "{ kind: string, target: string, status: 'failed', error?: string }",
    screen: "Responder red; limit removed",
    handle: actionFailed,
  },
  action_reconciled: {
    emitted: "now",
    payload: "{ kind: string, target: string, status: 'done'|'failed'|'expired', error?: string }",
    screen: "Same as action_done, action_failed or action_expired for that status",
    handle: actionReconciled,
  },
  action_expired: {
    emitted: "now",
    payload: "{ kind: string, target: string, status: 'expired' }",
    screen: "Limit removed; expired counter",
    handle: actionExpired,
  },
  fix_requested: {
    emitted: "now",
    payload: "{ decision_id: number, weakness: string, endpoint: string }",
    screen: "Fixer active; fix panel shows the weakness",
    handle: fixRequested,
  },
  process_started: {
    emitted: "expected",
    payload: "{ pid?: number, version?: string }",
    screen: "Start counter (the crash banner stays until incident_resumed)",
    handle: processStarted,
  },
  process_stopped_detected: {
    emitted: "expected",
    payload:
      "{ step?: string, step_index?: number, total_steps?: number, incident_id?: number, stopped_at_ms?: number, last_event_id?: number }",
    screen: "Crash banner: 'Stopped at step X'; the graph shows paused",
    handle: processStoppedDetected,
  },
  incident_resumed: {
    emitted: "expected",
    payload: "{ step: string, step_index?: number, total_steps?: number }",
    screen: "Crash banner: 'Picked up again from step X of Y'; that step's node active",
    handle: incidentResumed,
  },
  decoy_hit: {
    emitted: "expected",
    payload: "{ visitor?: string, path?: string, key_id?: string }",
    screen: "Decoy hit counter (never the key itself)",
    handle: decoyHit,
  },
  decoy_key_rotated: {
    emitted: "expected",
    payload: "{ key_id?: string, reason?: string }",
    screen: "Rotation counter (never the key itself)",
    handle: (state) => decoyKeyRotated(state),
  },
  visitor_trapped: {
    emitted: "expected",
    payload: "{ visitor: string (required), expires_at_ms: number (required) }",
    screen: "Trap appears in active limits with a countdown",
    handle: visitorTrapped,
  },
  trap_expired: {
    emitted: "expected",
    payload: "{ visitor: string (required unless the event has an action_id) }",
    screen: "Trap removed",
    handle: trapExpired,
  },
  fix_started: {
    emitted: "expected",
    payload: "{ branch?: string, run_id?: string }",
    screen: "Fixer active; fix running on the branch",
    handle: fixStarted,
  },
  tirion_run_finished: {
    emitted: "expected",
    payload: "{ ok: boolean (required), summary?: string }",
    screen: "ok: Fixer done, Judge active; not ok: Fixer red",
    handle: tirionRunFinished,
  },
  judge_check: {
    emitted: "expected",
    payload: "{ check: string (required), passed: boolean (required), detail?: string }",
    screen: "Judge check ticks off (latest result per check name); a failed check turns Judge red",
    handle: judgeCheck,
  },
  sonar_gate: {
    emitted: "expected",
    payload: "{ status: 'passed'|'failed'|'pending' (required), url?: string }",
    screen: "Quality gate badge; failed turns Judge red",
    handle: sonarGate,
  },
  pr_opened: {
    emitted: "expected",
    payload: "{ url: string (https), number?: number, branch?: string }",
    screen: "Fixer, Judge and PR done; pull request link",
    handle: prOpened,
  },
  fix_failed: {
    emitted: "expected",
    payload: "{ reason?: string, stage?: 'tirion'|'judge'|'sonar'|'pr' }",
    screen: "That stage's node red (Fixer by default); needs you",
    handle: fixFailed,
  },
  report_written: {
    emitted: "expected",
    payload: "{ night_id?: string, path?: string, cost_saved_usd?: number }",
    screen: "Reporter done; summary page shows the report",
    handle: reportWritten,
  },
  report_delivered: {
    emitted: "expected",
    payload: "{ channel?: string, ok?: boolean (default true) }",
    screen: "Report delivered (or Reporter red when ok is false)",
    handle: reportDelivered,
  },
};

/** The spec for a kind, or undefined for a kind this dashboard does not know. */
export function specFor(type: string): EventSpec | undefined {
  return Object.hasOwn(EVENT_MAP, type) ? EVENT_MAP[type] : undefined;
}
