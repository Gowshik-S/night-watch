import { clock } from "./night.js";
import { safeText } from "./privacy.js";
import type { NightRecords, RawEvent } from "./records.js";
import { FIX_DONE, FIX_FAILED, fixViews, type IncidentView } from "./views.js";

export interface NeedsYou {
  readonly kind: "pull_request" | "unclear" | "escalated" | "fix_failed" | "key_change";
  readonly incident_id: number | null;
  readonly text: string;
  readonly link: string | null;
}

/** What a person has to look at: pull requests, unclear and escalated incidents, waiting key changes. */
export function needsYou(records: NightRecords, views: readonly IncidentView[]): NeedsYou[] {
  const items: NeedsYou[] = [];
  for (const fix of fixViews(records)) {
    const id = fix.incidentId ?? null;
    if (fix.prUrl !== undefined && !FIX_DONE.test(fix.status))
      items.push({
        kind: "pull_request",
        incident_id: id,
        text: `Approve or close the pull request for incident #${String(id ?? 0)}.`,
        link: fix.prUrl,
      });
    else if (FIX_FAILED.test(fix.status))
      items.push({
        kind: "fix_failed",
        incident_id: id,
        text: `Tirion couldn't finish the fix for incident #${String(id ?? 0)}; the weak spot is still open.`,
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
  for (const event of records.events.filter((e) => /key.*(pending|approval|awaiting)/.test(e.type)))
    items.push({
      kind: "key_change",
      incident_id: event.incidentId,
      text: "A key change is waiting for your approval.",
      link: null,
    });
  return items;
}

export interface CrashResume {
  readonly time: string;
  readonly text: string;
}

function stepText(event: RawEvent): string {
  const step = event.data.step ?? event.data.step_index;
  const total = event.data.total_steps ?? event.data.steps;
  const name =
    typeof event.data.step_name === "string" ? ` (${safeText(event.data.step_name, 40)})` : "";
  const where =
    typeof step === "number" && typeof total === "number"
      ? ` from step ${String(step)} of ${String(total)}${name}`
      : name;
  const who = event.incidentId === null ? "a workflow" : `incident #${String(event.incidentId)}`;
  return `Picked up ${who} again${where}.`;
}

/** Restarts of the agents (several `night_started` events), workflow resumes and shop restarts. */
export function crashAndResume(records: NightRecords): CrashResume[] {
  const items: CrashResume[] = [];
  const { events } = records;
  events.forEach((event, index) => {
    if (event.type === "night_started") {
      const firstStart = events.findIndex((e) => e.type === "night_started");
      if (index === firstStart) return;
      const before = events[index - 1];
      const stopped = before === undefined ? "" : `Stopped around ${clock(before.createdAtMs)}, `;
      items.push({
        time: clock(event.createdAtMs),
        text: `${stopped}${stopped === "" ? "S" : "s"}tarted again at ${clock(event.createdAtMs)}.`,
      });
    } else if (event.type.includes("resum")) {
      items.push({ time: clock(event.createdAtMs), text: stepText(event) });
    } else if (event.type === "shop_restarted") {
      const reapplied = events.filter(
        (e) =>
          e.type === "action_reapplied" &&
          e.id > event.id &&
          e.createdAtMs - event.createdAtMs < 60_000,
      ).length;
      items.push({
        time: clock(event.createdAtMs),
        text: `The demo shop restarted; I put ${String(reapplied)} limit(s) back.`,
      });
    }
  });
  const reconciled = events.filter((e) => e.type === "action_reconciled");
  if (reconciled.length > 0)
    items.push({
      time: clock(reconciled[0]?.createdAtMs ?? 0),
      text: `Checked ${String(reconciled.length)} half-finished limit(s) against the shop after a restart.`,
    });
  return items;
}

export interface NightCosts {
  /** Model call units reserved (each unit is one request the model may answer). */
  readonly model_calls: number;
  readonly model_calls_by_agent: Record<string, number>;
  readonly rule_based_answers: number;
  readonly tirion_runs: number;
  /** Null when no fix recorded a cost. */
  readonly tirion_cost_usd: number | null;
}

export function nightCosts(records: NightRecords): NightCosts {
  const byAgent: Record<string, number> = {};
  let total = 0;
  for (const event of records.events.filter((e) => e.type === "model_call")) {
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
    tirion_runs: fixes.length,
    tirion_cost_usd:
      costs.length === 0 ? null : Math.round(costs.reduce((a, b) => a + b, 0) * 100) / 100,
  };
}
