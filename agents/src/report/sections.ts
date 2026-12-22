import { clock, zonedClock } from "./night.js";
import { safeText } from "./privacy.js";
import type { NightRecords, RawEvent } from "./records.js";
import { FIX_NOT_DONE, fixViews, type IncidentView } from "./views.js";

export interface NeedsYou {
  readonly kind: "pull_request" | "unclear" | "escalated" | "fix_failed" | "key_change";
  readonly incident_id: number | null;
  readonly text: string;
  readonly link: string | null;
}

/**
 * What a person has to look at: open pull requests, fixes that left a weak spot open, unclear and
 * escalated incidents, and a new decoy key the demo shop doesn't have yet.
 */
export function needsYou(records: NightRecords, views: readonly IncidentView[]): NeedsYou[] {
  const items: NeedsYou[] = [];
  for (const fix of fixViews(records)) {
    const id = fix.incidentId;
    if (fix.status === "pr_open" && fix.prUrl !== undefined)
      items.push({
        kind: "pull_request",
        incident_id: id,
        text: `Approve or close the pull request for incident #${String(id)}.`,
        link: fix.prUrl,
      });
    else if (FIX_NOT_DONE.includes(fix.status) && fix.ciFailedStep !== undefined)
      items.push({
        kind: "fix_failed",
        incident_id: id,
        text: `CI checks failed before the SonarQube scan (${safeText(fix.ciFailedStep, 40)}) on the pull request for incident #${String(id)}, so the quality gate never ran; the weak spot is still open.`,
        link: fix.prUrl ?? null,
      });
    else if (FIX_NOT_DONE.includes(fix.status))
      items.push({
        kind: "fix_failed",
        incident_id: id,
        text: `Tirion couldn't finish the fix for incident #${String(id)}; the weak spot is still open.`,
        link: null,
      });
  }
  for (const view of views) {
    const id = view.incident.id;
    if (view.incident.status === "escalated" || view.latest?.finalAction === "escalate")
      items.push({
        kind: "escalated",
        incident_id: id,
        text: `Incident #${String(id)} was handed to you: ${safeText(view.latest?.reason ?? "the workflow kept failing", 120)}`,
        link: null,
      });
    else if (view.latest?.analysis.verdict === "unclear")
      items.push({
        kind: "unclear",
        incident_id: id,
        text: `Have a look at incident #${String(id)}: I couldn't tell attack from rush.`,
        link: null,
      });
  }
  for (const key of records.decoyKeys.filter(
    (k) => k.status === "active" && k.pushStatus === "failed",
  ))
    items.push({
      kind: "key_change",
      incident_id: key.incidentId,
      text: `The new decoy key (${safeText(key.keyId, 20)}) never reached the demo shop${key.error === null ? "" : `: ${safeText(key.error, 100)}`}.`,
      link: null,
    });
  return items;
}

export interface CrashResume {
  readonly time: string;
  readonly text: string;
}

/** "incident #4" or "the fix for incident #4", from a lifecycle event's `workflow` field. */
function workflowName(event: RawEvent): string {
  const id = event.incidentId ?? event.data.incident_id;
  const incident = typeof id === "number" ? `incident #${String(id)}` : "a workflow";
  return event.data.workflow === "fix" ? `the fix for ${incident}` : incident;
}

const capitalised = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** "step 4 of 6 (respond)" from `step`, `step_index` and `total_steps`, or undefined. */
export function stepText(data: Readonly<Record<string, unknown>>): string | undefined {
  const { step, step_index: index, total_steps: total } = data;
  if (typeof index !== "number" || typeof total !== "number") return undefined;
  const name = typeof step === "string" && step !== "" ? ` (${safeText(step, 40)})` : "";
  return `step ${String(index)} of ${String(total)}${name}`;
}

/** One line for a `process_started` event, or undefined for the night's first, normal start. */
function restartText(
  events: readonly RawEvent[],
  index: number,
  firstStart: number,
  timeZone: string,
): string | undefined {
  const start = events[index];
  if (start === undefined) return undefined;
  const nextStart = events.findIndex((e, i) => i > index && e.type === "process_started");
  const after = nextStart < 0 ? events.slice(index + 1) : events.slice(index + 1, nextStart);
  const crashed = after.some((e) => e.type === "process_stopped_detected");
  if (index === firstStart && !crashed) return undefined;
  const before = events[index - 1];
  const at = zonedClock(start.createdAtMs, timeZone);
  const around = before === undefined ? "" : ` around ${zonedClock(before.createdAtMs, timeZone)}`;
  return crashed
    ? `Night Watch stopped without a clean shutdown${around}; started again at ${at}.`
    : `Night Watch stopped cleanly${around}; started again at ${at}.`;
}

/**
 * Restarts of the agents (`process_started`, with `process_stopped_detected` after a crash), the
 * step each workflow had reached and was picked up again from (`incident_resumed`), and shop
 * restarts.
 */
export function crashAndResume(records: NightRecords): CrashResume[] {
  const items: CrashResume[] = [];
  const { events } = records;
  const zone = records.window.rules.timeZone;
  const firstStart = events.findIndex((e) => e.type === "process_started");
  events.forEach((event, index) => {
    const time = clock(event.createdAtMs, zone);
    if (event.type === "process_started") {
      const text = restartText(events, index, firstStart, zone);
      if (text !== undefined) items.push({ time, text });
    } else if (event.type === "process_stopped_detected") {
      const step = stepText(event.data);
      if (step !== undefined)
        items.push({ time, text: `${capitalised(workflowName(event))} was at ${step}.` });
    } else if (event.type === "incident_resumed") {
      const step = stepText(event.data);
      items.push({
        time,
        text: `Picked up ${workflowName(event)} again${step === undefined ? "" : ` from ${step}`}.`,
      });
    } else if (event.type === "shop_restarted") {
      const reapplied = events.filter(
        (e) =>
          e.type === "action_reapplied" &&
          e.id > event.id &&
          e.createdAtMs - event.createdAtMs < 60_000,
      ).length;
      items.push({
        time,
        text: `The demo shop restarted; I put ${String(reapplied)} limit(s) back.`,
      });
    }
  });
  const reconciled = events.filter((e) => e.type === "action_reconciled");
  if (reconciled.length > 0)
    items.push({
      time: clock(reconciled[0]?.createdAtMs ?? 0, zone),
      text: `Checked ${String(reconciled.length)} half-finished limit(s) against the shop after a restart.`,
    });
  return items;
}

export interface NightCosts {
  /**
   * Model call units the deciding agents reserved (each unit is one request the model may answer).
   * The Reporter's own calls are left out: they are made after this summary is built, so they are
   * never part of it (the report says so).
   */
  readonly model_calls: number;
  readonly model_calls_by_agent: Record<string, number>;
  readonly rule_based_answers: number;
  readonly tirion_runs: number;
  /** Null when no fix recorded a cost. */
  readonly tirion_cost_usd: number | null;
}

/** The Reporter's agent id in `model_call` events (kept here so the summary needs no model code). */
export const REPORTER_AGENT_ID = "reporter";

export function nightCosts(records: NightRecords): NightCosts {
  const byAgent: Record<string, number> = {};
  let total = 0;
  const calls = records.events.filter(
    (e) => e.type === "model_call" && e.data.agent !== REPORTER_AGENT_ID,
  );
  for (const event of calls) {
    const units = typeof event.data.units === "number" ? event.data.units : 1;
    const agent = typeof event.data.agent === "string" ? safeText(event.data.agent, 20) : "unknown";
    byAgent[agent] = (byAgent[agent] ?? 0) + units;
    total += units;
  }
  const fixes = fixViews(records);
  const costs = fixes.map((f) => f.costUsd).filter((c): c is number => c !== undefined);
  return {
    model_calls: total,
    model_calls_by_agent: byAgent,
    rule_based_answers: records.decisions.reduce(
      (n, d) => n + (d.analysisSource === "rules" ? 1 : 0) + (d.proposalSource === "rules" ? 1 : 0),
      0,
    ),
    tirion_runs: fixes.reduce((n, f) => n + f.tirionRuns, 0),
    tirion_cost_usd:
      costs.length === 0 ? null : Math.round(costs.reduce((a, b) => a + b, 0) * 100) / 100,
  };
}
