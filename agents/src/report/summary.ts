import { COMMANDER_ACTIONS, VERDICTS, isBlocking } from "@night-watch/shared";
import { estimateCostSaved, type CostSaved } from "./cost.js";
import { findMistakes, type MistakeReport } from "./mistakes.js";
import { clock, zonedDateTime } from "./night.js";
import { maskAddresses, preview, safeText } from "./privacy.js";
import type { NightRecords } from "./records.js";
import { isSshSubject } from "../sentinel/ssh.js";
import {
  crashAndResume,
  needsYou,
  nightCosts,
  type CrashResume,
  type NeedsYou,
  type NightCosts,
} from "./sections.js";
import { sshSummary, type SshSummary } from "./ssh-section.js";
import { truthForWindow, type TruthData } from "./truth.js";
import {
  appliedLimits,
  fixViews,
  incidentViews,
  longestLimitSeconds,
  type IncidentView,
} from "./views.js";

export interface TimelineEntry {
  readonly incident_id: number;
  /** `HH:MM` in the summary's `time_zone`, from the log time the incident was first seen. */
  readonly time: string;
  /** Masked address or a short visitor id preview. */
  readonly subject: string;
  readonly subject_kind: "visitor" | "address";
  readonly verdict: string;
  readonly attack_type: string | null;
  readonly action: string;
  readonly result: string;
  /** Sanitised preview of the busiest path. */
  readonly top_path: string;
}

export interface NightSummary {
  readonly night_id: string;
  readonly window: {
    readonly start: string;
    readonly end: string;
    /** `YYYY-MM-DD HH:MM` in `time_zone`. */
    readonly local_start: string;
    readonly local_end: string;
  };
  /** IANA zone every `HH:MM` in the summary is written in (`NW_TIMEZONE`). */
  readonly time_zone: string;
  readonly generated_at: string;
  readonly headline_facts: {
    readonly attacks_stopped: number;
    readonly rushes_let_through: number;
    readonly needs_you: number;
    readonly mistakes: number;
  };
  readonly totals: {
    readonly incidents: number;
    readonly decisions: number;
    readonly by_verdict: Record<string, number>;
    readonly by_action: Record<string, number>;
    readonly limits_applied: number;
    readonly actions_failed: number;
  };
  readonly timeline: readonly TimelineEntry[];
  readonly mistakes: MistakeReport;
  readonly cost_saved: CostSaved;
  readonly needs_you: readonly NeedsYou[];
  readonly crash_resume: readonly CrashResume[];
  readonly costs: NightCosts;
  readonly fixes: readonly {
    readonly incident_id: number;
    readonly status: string;
    readonly pull_request: string | null;
  }[];
  readonly decoy_keys: {
    readonly total: number;
    readonly retired: number;
    readonly active: number;
  };
  readonly trap: {
    readonly trapped_visitors: number;
    /** `visitor_trapped` events: each time a trap took effect. */
    readonly trap_events: number;
    readonly logged_tries: number;
    readonly previews: readonly string[];
  };
  readonly truth: { readonly available: boolean; readonly waves: number };
  /** The SSH watch (docs/12-phase-ssh-watch.md). */
  readonly ssh: SshSummary;
}

function subjectLabel(view: IncidentView): string {
  const { incident } = view;
  if (isSshSubject(incident.subject)) return `ssh/${preview(maskAddresses(incident.address), 40)}`;
  return incident.subjectKind === "address"
    ? maskAddresses(preview(incident.subject, 40))
    : preview(incident.subject, 24);
}

function result(view: IncidentView, records: NightRecords, nowMs: number): string {
  const latest = view.latest;
  if (latest === undefined) return "no decision yet";
  const limits = appliedLimits(view);
  const failed = view.actions.filter((a) => a.status === "failed");
  if (limits.length > 0) {
    const seconds = longestLimitSeconds(view, limits, records.events, nowMs);
    if (latest.finalAction === "block") {
      const lockdown = limits.some((a) => a.kind === "ssh_lockdown") ? ", with a lockdown" : "";
      return `address blocked at the SSH decoy for up to ${String(seconds)} s${lockdown}`;
    }
    const what = latest.finalAction === "trap" ? "trapped" : "slowed down";
    const visitors = new Set(limits.map((a) => a.target)).size;
    return `${String(visitors)} visitor(s) ${what} for up to ${String(seconds)} s${failed.length > 0 ? `, ${String(failed.length)} failed` : ""}`;
  }
  if (failed.length > 0) return `limit failed: ${safeText(failed[0]?.error ?? "no reason", 80)}`;
  const byAction: Record<string, string> = {
    watch: "watched, nobody limited",
    escalate: "handed to you",
    request_fix: "fix requested from Tirion",
    slow_down: "limit not applied",
    trap: "trap not applied",
    block: "block not applied",
  };
  return byAction[latest.finalAction] ?? latest.finalAction;
}

export const MAX_TIMELINE = 200;

function timeline(
  views: readonly IncidentView[],
  records: NightRecords,
  nowMs: number,
): TimelineEntry[] {
  return views.slice(0, MAX_TIMELINE).map((view) => ({
    incident_id: view.incident.id,
    time: clock(view.incident.firstSeenMs, records.window.rules.timeZone),
    subject: subjectLabel(view),
    subject_kind: view.incident.subjectKind,
    verdict: view.latest?.analysis.verdict ?? "undecided",
    attack_type: view.latest?.analysis.attack_type ?? null,
    action: view.latest?.finalAction ?? "none",
    result: result(view, records, nowMs),
    top_path: preview(view.incident.signals.top_path ?? ""),
  }));
}

function countBy(keys: readonly string[], values: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function decoyKeys(records: NightRecords): NightSummary["decoy_keys"] {
  const retired = records.decoyKeys.filter((key) => key.status === "retired").length;
  return {
    total: records.decoyKeys.length,
    retired,
    active: records.decoyKeys.length - retired,
  };
}

/** Visitors with a trap in force at some point of the night. */
function trappedVisitors(views: readonly IncidentView[]): Set<string> {
  return new Set(
    views.flatMap((v) =>
      appliedLimits(v)
        .filter((a) => a.kind === "trap")
        .map((a) => a.target),
    ),
  );
}

function trap(records: NightRecords, views: readonly IncidentView[]): NightSummary["trap"] {
  const rows = records.trapRequests;
  const previews = [...new Set(rows.map((row) => row.path))].slice(0, 3).map((p) => preview(p, 24));
  return {
    trapped_visitors: trappedVisitors(views).size,
    trap_events: records.events.filter((e) => e.type === "visitor_trapped").length,
    logged_tries: rows.length,
    previews,
  };
}

/**
 * Builds the night's summary from its records (SQLite only) and, when present, the traffic truth
 * data. Pure: the same inputs always give the same summary. Every fact the report states comes
 * from here.
 */
export function buildNightSummary(
  records: NightRecords,
  fullTruth: TruthData | undefined,
  nowMs: number,
): NightSummary {
  // Only the night's own waves: another night's traffic must not score this one.
  const truth = fullTruth === undefined ? undefined : truthForWindow(fullTruth, records.window);
  const views = incidentViews(records);
  const endMs = Math.min(nowMs, records.window.endMs);
  const zone = records.window.rules.timeZone;
  const mistakes = findMistakes(records, truth, endMs);
  const needs = needsYou(records, views);
  const verdicts = views.map((v) => v.latest?.analysis.verdict ?? "undecided");
  const attacksStopped = views.filter(
    (v) =>
      v.latest?.analysis.verdict === "attack" &&
      (appliedLimits(v).length > 0 || v.latest.finalAction === "request_fix"),
  ).length;
  const rushes = views.filter(
    (v) => v.latest?.analysis.verdict === "real_rush" && !isBlocking(v.latest.finalAction),
  ).length;
  return {
    night_id: records.window.nightId,
    window: {
      start: new Date(records.window.startMs).toISOString(),
      end: new Date(records.window.endMs).toISOString(),
      local_start: zonedDateTime(records.window.startMs, zone),
      local_end: zonedDateTime(records.window.endMs, zone),
    },
    time_zone: zone,
    generated_at: new Date(nowMs).toISOString(),
    headline_facts: {
      attacks_stopped: attacksStopped,
      rushes_let_through: rushes,
      needs_you: needs.length,
      mistakes: mistakes.items.length,
    },
    totals: {
      incidents: views.length,
      decisions: records.decisions.length,
      by_verdict: countBy([...VERDICTS, "undecided"], verdicts),
      by_action: countBy(
        COMMANDER_ACTIONS,
        views.flatMap((v) => (v.latest === undefined ? [] : [v.latest.finalAction])),
      ),
      limits_applied: views.reduce((n, v) => n + appliedLimits(v).length, 0),
      actions_failed: records.actions.filter((a) => a.status === "failed").length,
    },
    timeline: timeline(views, records, endMs),
    mistakes,
    cost_saved: estimateCostSaved(records.traffic, records.trapRequests, trappedVisitors(views)),
    needs_you: needs,
    crash_resume: crashAndResume(records),
    costs: nightCosts(records),
    fixes: fixViews(records).map((f) => ({
      incident_id: f.incidentId,
      status: f.status,
      pull_request: f.prUrl ?? null,
    })),
    decoy_keys: decoyKeys(records),
    trap: trap(records, views),
    truth: { available: truth !== undefined, waves: truth?.waves.length ?? 0 },
    ssh: sshSummary(records.sshObservations, records.actions),
  };
}
