/**
 * THE mapping from event kind (the `events.type` column) to screen state. One entry per kind:
 *
 * - `source`: the agents file that appends it (`appendEvent`), so the shape can be checked there.
 * - `payload`: the `events.data` JSON shape the agents write and the dashboard reads (every field
 *   is optional unless the shape says "required"; a missing optional field just shows less).
 *   `incident_id` and `action_id` are the events table's own columns, not payload fields.
 * - `screen`: what the event changes on the screen.
 * - `handle`: the pure update. It returns `null` when a required field is missing; the event then
 *   goes to the "other activity" feed instead. A kind not in this table goes there too, so a new
 *   kind never crashes the screen.
 *
 * Every kind in agents/src/db/events.ts is either here or in AUDIT_KINDS: audit-trail records the
 * screen deliberately lists under "other activity", as it does any unknown kind.
 *
 * The read-only API adds the immutable decision fields to `decision_recorded` and the incident's
 * subject to `incident_opened`, which the agents do not send (see server/enrich.ts), and masks
 * every string. Emitting these fields directly is fine: fields already present are kept.
 */
import * as incident from "./handlers-incident.js";
import * as night from "./handlers-night.js";
import type { Handled } from "./handler-kit.js";
import type { DashboardState, WireEvent } from "./types.js";

export { actionWords, safeUrl, stepNode, type Handled } from "./handler-kit.js";

export interface EventSpec {
  readonly source: string;
  readonly payload: string;
  readonly screen: string;
  readonly handle: (state: DashboardState, event: WireEvent) => Handled | null;
}

const ACTION_CREATED =
  "{ kind: string, target: string, expires_at_ms: number|null, reason?: string }";
const ACTION_STATUS = "{ kind: string, target: string, status: string, error?: string }";

export const EVENT_MAP: Readonly<Record<string, EventSpec>> = {
  // ---- Incidents (Sentinel) and decisions ----
  incident_opened: {
    source: "agents/src/db/incidents.ts",
    payload:
      "{ triggers: string[], subject_kind: 'visitor'|'address' } (+ subject, address, first_seen_ms, last_seen_ms and the signals' window_seconds from the API)",
    screen:
      "New incident; Sentinel done, Analyst active; incident counter; its wave on the traffic chart",
    handle: incident.incidentOpened,
  },
  incident_updated: {
    source: "agents/src/db/incidents.ts",
    payload:
      "{ revision: number, triggers: string[], new_visitors: number } (+ last_seen_ms from the API)",
    screen:
      "Incident revision and triggers; Sentinel done; the wave grows to the last traffic seen",
    handle: incident.incidentUpdated,
  },
  incident_status: {
    source: "agents/src/db/incidents.ts",
    payload: "{ status: 'open'|'watching'|'acted'|'escalated'|'fix_requested', reason: string }",
    screen:
      "Incident status; watching/acted: Responder done; fix_requested: Fixer active; escalated: needs you",
    handle: incident.incidentStatus,
  },
  incident_closed: {
    source: "agents/src/db/incidents.ts",
    payload: "{ status: 'closed', reason: string } (+ last_seen_ms from the API)",
    screen: "Incident closed",
    handle: incident.incidentClosed,
  },
  decision_recorded: {
    source: "agents/src/db/decisions.ts",
    payload:
      "{ decision_id: number, verdict: 'attack'|'real_rush'|'unclear', final_action: string, policy_rules: string[], targets: number } (+ the decision's columns from the API)",
    screen:
      "Verdict, confidence, evidence, action, policy override; Analyst and Commander done, Responder active",
    handle: incident.decisionRecorded,
  },
  decision_resumed: {
    source: "agents/src/loop.ts",
    payload: "{ decision_id: number }",
    screen: "Responder active again for a decision recorded before a stop",
    handle: incident.decisionResumed,
  },
  model_call: {
    source: "agents/src/models/budget.ts",
    payload: "{ agent: 'analyst'|'commander'|string, units: number }",
    screen: "Model call counter; the calling agent's node active",
    handle: incident.modelCall,
  },
  workflow_failed: {
    source: "agents/src/loop.ts",
    payload: "{ attempts: number, problem: string }",
    screen: "The active node turns red; failure counter",
    handle: incident.workflowFailed,
  },
  // ---- Responder ----
  action_starting: {
    source: "agents/src/db/actions.ts",
    payload: ACTION_CREATED,
    screen: "Responder active; limit appears (starting) when it has an expiry",
    handle: incident.actionStarting,
  },
  action_recorded: {
    source: "agents/src/db/actions.ts",
    payload: ACTION_CREATED,
    screen:
      "Responder done (watch, request_fix, escalate: nothing applied to the shop); watch counter",
    handle: incident.actionRecorded,
  },
  action_skipped: {
    source: "agents/src/db/actions.ts",
    payload: ACTION_CREATED,
    screen: "Responder done; the reason a target was not limited",
    handle: incident.actionSkipped,
  },
  action_done: {
    source: "agents/src/db/actions.ts",
    payload: ACTION_STATUS,
    screen: "Responder done; limit active with countdown; slow_down/trap: limits-applied counter",
    handle: incident.actionDone,
  },
  action_failed: {
    source: "agents/src/db/actions.ts",
    payload: ACTION_STATUS,
    screen: "Responder red; limit removed",
    handle: incident.actionFailed,
  },
  action_expired: {
    source: "agents/src/db/actions.ts",
    payload: ACTION_STATUS,
    screen: "Limit removed; expired counter",
    handle: incident.actionExpired,
  },
  action_superseded: {
    source: "agents/src/db/actions.ts",
    payload: ACTION_STATUS,
    screen: "Limit removed (a newer action replaced it)",
    handle: incident.actionSuperseded,
  },
  action_reconciled: {
    source: "agents/src/responder/responder.ts",
    payload: ACTION_STATUS,
    screen:
      "Same as action_done, action_failed, action_expired or action_superseded for that status",
    handle: incident.actionReconciled,
  },
  action_unreachable: {
    source: "agents/src/db/actions.ts",
    payload: "{ kind: string, target: string, error: string }",
    screen: "Activity line: the shop did not answer, the action is retried",
    handle: incident.actionUnreachable,
  },
  shop_restarted: {
    source: "agents/src/responder/shop-sync.ts",
    payload: "{ boot_id: string, previous_boot_id: string, limits_lost: number }",
    screen: "Activity line: the shop restarted and lost limits are applied again",
    handle: incident.shopRestarted,
  },
  action_reapplied: {
    source: "agents/src/responder/shop-sync.ts",
    payload: "{ kind: string, target: string }",
    screen: "Activity line: a lost limit is back",
    handle: incident.actionReapplied,
  },
  action_reapply_failed: {
    source: "agents/src/responder/shop-sync.ts",
    payload: "{ error: string } (an action_failed follows)",
    screen: "Activity line: a lost limit could not be applied again",
    handle: incident.actionReapplyFailed,
  },
  // ---- Crash and resume ----
  process_started: {
    source: "agents/src/lifecycle.ts",
    payload:
      "{ pid: number, host: string, owner: string, unfinished: number, unfinished_fixes: number }",
    screen: "Start counter (the crash banner stays until incident_resumed)",
    handle: night.processStarted,
  },
  process_stopped: {
    source: "agents/src/lifecycle.ts",
    payload: "{ pid: number, owner: string, clean: true }",
    screen: "Activity line: a clean stop",
    handle: night.processStopped,
  },
  process_stopped_detected: {
    source: "agents/src/lifecycle.ts",
    payload:
      "{ incident_id: number|null, workflow?: 'incident'|'fix', step: string|null, step_index: number|null, total_steps: number|null, previous_pid: number|null }",
    screen:
      "Crash banner: 'Stopped at step X of Y' (one crash per startup); the graph shows paused",
    handle: night.processStoppedDetected,
  },
  incident_resumed: {
    source: "agents/src/workflow/durable.ts",
    payload:
      "{ incident_id: number, workflow: 'incident'|'fix', step: string, step_index: number, total_steps: number, journal_run_id: string }",
    screen: "Crash banner: 'Picked up again from step X of Y'; that step's node active",
    handle: night.incidentResumed,
  },
  workflow_step_indeterminate: {
    source: "agents/src/workflow/durable.ts",
    payload:
      "{ workflow: 'incident'|'fix', step: string, reconciled: number, old_journal_run_id: string, new_journal_run_id: string }",
    screen: "Activity line: a step cut off mid-call runs again after its records were checked",
    handle: night.workflowStepIndeterminate,
  },
  workflow_resume_refused: {
    source: "agents/src/workflow/durable.ts",
    payload: "{ workflow: 'incident'|'fix', reason: string, checkpoint_id: string, step: string }",
    screen: "Activity line: an outdated checkpoint was refused and the workflow starts over",
    handle: night.workflowResumeRefused,
  },
  // ---- Decoys and the trap ----
  decoy_hit: {
    source: "agents/src/sentinel/sentinel.ts (payload: sentinel/decoy-events.ts)",
    payload: "{ visitor: string, path: string, key_id?: string, hits: number, key_uses: number }",
    screen: "Decoy hit and decoy key use counters grow by requests (never the key itself)",
    handle: night.decoyHit,
  },
  decoy_key_rotated: {
    source: "agents/src/db/decoy-keys.ts",
    payload: "{ key_id: string, retired_key_id: string|null, reason: string }",
    screen: "Rotation counter (never the key itself)",
    handle: night.decoyKeyRotated,
  },
  decoy_key_pushed: {
    source: "agents/src/db/decoy-keys.ts",
    payload: "{ key_id: string }",
    screen: "Activity line: the shop serves the new decoy key",
    handle: night.decoyKeyPushed,
  },
  decoy_key_push_failed: {
    source: "agents/src/db/decoy-keys.ts",
    payload: "{ key_id: string, error: string }",
    screen: "Activity line: the new decoy key did not reach the shop",
    handle: night.decoyKeyPushed,
  },
  ssh_address_warning: {
    source: "agents/src/sentinel/ssh.ts",
    payload: "{ address: string, gateway: boolean, seen_at: string }",
    screen:
      "Activity line: in public mode the SSH decoy saw a private or Docker gateway address (it may miss attackers)",
    handle: night.sshAddressWarning,
  },
  visitor_trapped: {
    source: "agents/src/db/actions.ts",
    payload: "{ visitor: string (required), expires_at_ms: number (required) }",
    screen: "The trap action's limit shows as a trap with a countdown; trap counter",
    handle: night.visitorTrapped,
  },
  trap_expired: {
    source: "agents/src/db/actions.ts",
    payload:
      "{ visitor: string (required unless the event has an action_id), reason: 'expired'|'superseded' }",
    screen: "Trap removed (its action_expired did the counting)",
    handle: night.trapExpired,
  },
  // ---- Fixer (Tirion), Judge, SonarQube, pull request ----
  fix_requested: {
    source: "agents/src/workflow/steps.ts",
    payload: "{ decision_id: number, weakness: string, endpoint: string }",
    screen: "Fixer active; fix panel shows the weakness",
    handle: night.fixRequested,
  },
  fix_started: {
    source: "agents/src/fixer/fixer.ts",
    payload: "{ fix_id: number, branch: string, run_id: string, vortex: string }",
    screen: "Fixer active; fix running on the branch",
    handle: night.fixStarted,
  },
  tirion_run_finished: {
    source: "agents/src/fixer/fixer.ts",
    payload:
      "{ fix_id: number, ok: boolean (required), summary: string, attempt: number, outcome: string, cost_usd: number|null }",
    screen: "ok: Fixer done, Judge active (checks start over); not ok: Fixer red",
    handle: night.tirionRunFinished,
  },
  judge_check: {
    source: "agents/src/fixer/fixer.ts",
    payload:
      "{ fix_id: number, check: string (required), passed: boolean (required), detail: string, attempt: number }",
    screen: "Judge check ticks off (latest result per check name); a failed check turns Judge red",
    handle: night.judgeCheck,
  },
  pr_opened: {
    source: "agents/src/fixer/publish.ts",
    payload:
      "{ fix_id: number, url: string (https), number: number, branch: string, reused: boolean }",
    screen: "Fixer, Judge and PR done; pull request link",
    handle: night.prOpened,
  },
  sonar_gate: {
    source: "agents/src/fixer/publish.ts",
    payload:
      "{ fix_id: number, status: 'passed'|'failed'|'pending' (required), configured: boolean, detail: string, url?: string, ci_failed_step?: string }",
    screen:
      "Quality gate badge (not configured shows as pending; ci_failed_step: CI failed before the scan, gate not run); failed turns Judge red",
    handle: night.sonarGate,
  },
  fix_failed: {
    source: "agents/src/fixer/fixer.ts",
    payload:
      "{ fix_id: number, status: 'failed'|'rejected'|'skipped', reason: string, stage?: 'tirion'|'judge'|'sonar'|'pr' }",
    screen: "That stage's node red (Fixer by default); needs you",
    handle: night.fixFailed,
  },
  // ---- Reporter ----
  report_written: {
    source: "agents/src/report/generate.ts",
    payload:
      "{ night_id: string, path: string, writer: 'agent'|'template', report_sha256: string, blocked_requests: number, trapped_requests: number, compute_seconds_saved: number, megabytes_saved: number }",
    screen: "Reporter done; summary page shows the report and what it saved",
    handle: night.reportWritten,
  },
  report_delivered: {
    source: "agents/src/report/delivery.ts",
    payload: "{ night_id: string, channel: string, ok: boolean, detail: string }",
    screen: "Report delivered (or Reporter red when ok is false)",
    handle: night.reportDelivered,
  },
};

/**
 * Real kinds the screen leaves to the "other activity" feed on purpose: the agents' own audit
 * trail (step-by-step records of work the table above already shows).
 */
export const AUDIT_KINDS: readonly string[] = [
  "shop_boot_seen",
  "windows_pruned",
  "trap_requests_pruned",
  "fix_queued",
  "fix_step_starting",
  "fix_step_done",
  "fix_step_failed",
  "report_delivery_starting",
  // The SSH watch: retention deletions and the ssh-trap's boot IDs (restarts put blocks back).
  "ssh_observations_pruned",
  "ssh_trap_boot_seen",
  "ssh_trap_restarted",
];

/** The spec for a kind, or undefined for a kind this dashboard does not know. */
export function specFor(type: string): EventSpec | undefined {
  return Object.hasOwn(EVENT_MAP, type) ? EVENT_MAP[type] : undefined;
}
