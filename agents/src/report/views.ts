import { isBlocking } from "@night-watch/shared";
import type { ActionRecord } from "../db/actions.js";
import type { Decision } from "../db/decisions.js";
import type { Incident } from "../db/incidents.js";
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

/** Limits that really reached the demo shop (applied, possibly expired since). */
export function appliedLimits(view: IncidentView): ActionRecord[] {
  return view.actions.filter(
    (a) => isBlocking(a.kind) && (a.status === "done" || a.status === "expired"),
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

/** A string field from a row of another phase's table, by the first matching column name. */
export function pick(
  row: Readonly<Record<string, unknown>>,
  names: readonly string[],
): string | undefined {
  for (const name of names) {
    const value = row[name];
    if (typeof value === "string" && value !== "") return value;
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

export function pickNumber(
  row: Readonly<Record<string, unknown>>,
  names: readonly string[],
): number | undefined {
  for (const name of names) {
    const value = row[name];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** A fix row (phase 6) in the shape the report needs. */
export interface FixView {
  readonly incidentId: number | undefined;
  readonly status: string;
  readonly prUrl: string | undefined;
  readonly costUsd: number | undefined;
  readonly problem: string | undefined;
}

const PR_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~/-]+$/;

export function fixViews(records: NightRecords): FixView[] {
  return (records.optional.fixes ?? []).map((row) => {
    const pr = pick(row, ["pr_url", "pull_request_url", "pr_link", "pull_request"]);
    return {
      incidentId: pickNumber(row, ["incident_id"]),
      status: pick(row, ["status", "state", "outcome"]) ?? "unknown",
      prUrl: pr !== undefined && PR_URL.test(pr) ? pr : undefined,
      costUsd: pickNumber(row, ["tirion_cost_usd", "cost_usd", "total_cost_usd"]),
      problem: pick(row, ["error", "judge_reason", "reason", "failure"]),
    };
  });
}

export const FIX_FAILED = /reject|fail|gave_up|give_up|error|timeout|timed_out/i;
export const FIX_DONE = /merged|closed/i;
