import { isSshLimit, type ActionKind } from "@night-watch/shared";
import type { ActionRecord } from "../db/actions.js";
import type { Decision } from "../db/decisions.js";
import type { Incident } from "../db/incidents.js";
import { ciFailedStepOf } from "../fixer/github.js";
import type { FixStatus } from "../fixer/store.js";
import type { NightRecords, RawEvent } from "./records.js";

/** One incident with its latest decision and its actions. */
export interface IncidentView {
  readonly incident: Incident;
  readonly latest: Decision | undefined;
  readonly decisions: number;
  readonly actions: readonly ActionRecord[];
}

export function incidentViews(records: NightRecords): IncidentView[] {
  return records.incidents.map((incident) => {
    const decisions = records.decisions.filter((d) => d.incidentId === incident.id);
    return {
      incident,
      latest: decisions.at(-1),
      decisions: decisions.length,
      actions: records.actions.filter((a) => a.incidentId === incident.id),
    };
  });
}

/** Kinds that limit someone: in the demo shop, or at the decoy SSH server. */
export function isLimit(kind: ActionKind): boolean {
  return kind === "slow_down" || kind === "trap" || isSshLimit(kind);
}

/** Limits that really reached the demo shop or the ssh-trap (applied, possibly expired since). */
export function appliedLimits(view: IncidentView): ActionRecord[] {
  return view.actions.filter(
    (a) => isLimit(a.kind) && (a.status === "done" || a.status === "expired"),
  );
}

function firstEvent(events: readonly RawEvent[], actionId: string, types: readonly string[]) {
  return events.find((e) => e.actionId === actionId && types.includes(e.type));
}

/**
 * How long a limit really held, in seconds: from the moment it was applied until it expired (or the
 * end of the night). Falls back to the decided duration when the events are missing.
 */
export function limitSeconds(
  action: ActionRecord,
  events: readonly RawEvent[],
  decidedSeconds: number,
  endMs: number,
): number {
  const start = firstEvent(events, action.actionId, ["action_done", "action_reconciled"]);
  if (start === undefined) return decidedSeconds;
  const expired = firstEvent(events, action.actionId, ["action_expired"]);
  const end = Math.min(expired?.createdAtMs ?? action.expiresAtMs ?? endMs, endMs);
  return Math.max(0, Math.round((end - start.createdAtMs) / 1000));
}

/** The longest time any of `limits` held. */
export function longestLimitSeconds(
  view: IncidentView,
  limits: readonly ActionRecord[],
  events: readonly RawEvent[],
  endMs: number,
): number {
  const decided = view.latest?.finalDurationSeconds ?? 0;
  return limits.reduce((max, a) => Math.max(max, limitSeconds(a, events, decided, endMs)), 0);
}

/** A `fixes` row (phase 6) in the shape the report needs. */
export interface FixView {
  readonly incidentId: number;
  readonly status: FixStatus;
  /** Only a GitHub pull request link; anything else is left out of the report. */
  readonly prUrl: string | undefined;
  readonly costUsd: number | undefined;
  readonly tirionRuns: number;
  readonly problem: string | undefined;
  /** The CI step that failed before the SonarQube scan, so the quality gate never ran. */
  readonly ciFailedStep: string | undefined;
}

/** A pull request on github.com, nothing else: the link is sent to Discord and the report. */
export const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;

/** Fix statuses that leave the weak spot open: the Judge said no, it failed, or never ran. */
export const FIX_NOT_DONE: readonly FixStatus[] = ["rejected", "failed", "skipped"];

export function fixViews(records: NightRecords): FixView[] {
  return records.fixes.map((fix) => ({
    incidentId: fix.incidentId,
    status: fix.status,
    prUrl: fix.prUrl !== null && PR_URL.test(fix.prUrl) ? fix.prUrl : undefined,
    costUsd: fix.costUsd ?? undefined,
    tirionRuns: fix.tirionRuns,
    problem: fix.failure ?? undefined,
    ciFailedStep: ciFailedStepOf(fix.failure),
  }));
}
