import type { DecidedSnapshot } from "../db/incidents.js";
import type { SubjectKind } from "../sentinel/aggregate.js";
import type { Trigger } from "../sentinel/detect.js";
import type { IncidentSignals } from "../sentinel/signals.js";
import { clearCutPattern } from "./floor.js";

/** Triggers that are attack signals (a busy or crowded shared address may be a real rush). */
const RUSH_LIKE: readonly Trigger[] = ["busy_address", "many_visitors"];

/** The rate must at least double, and by at least this many requests per second. */
export const ESCALATION_MIN_RPS_GAIN = 1;

export interface EscalationSubject {
  readonly subjectKind: SubjectKind;
  readonly triggers: readonly Trigger[];
  readonly signals: IncidentSignals;
  readonly decidedSnapshot: DecidedSnapshot | null;
}

const rps = (n: number): string => String(Math.round(n * 10) / 10);

/**
 * Why the incident grew materially since its last decision, or undefined when it did not (or no
 * decision snapshot exists). Pure. Material: a new attack signal (trigger), the rate at least
 * doubled, or the numbers became a clear-cut flood or password guessing (analyst/floor.ts).
 */
export function escalationReason(
  incident: EscalationSubject,
  floodRps: number,
): string | undefined {
  const before = incident.decidedSnapshot;
  if (before === null) return undefined;
  const known = new Set(before.triggers);
  const added = incident.triggers.filter((t) => !known.has(t) && !RUSH_LIKE.includes(t));
  if (added.length > 0) return `new attack signal (${added.join(", ")})`;
  const was = before.signals.rps;
  const now = incident.signals.rps;
  if (now >= 2 * was && now - was >= ESCALATION_MIN_RPS_GAIN)
    return `rate doubled (${rps(was)} to ${rps(now)} requests/s)`;
  const clearBefore = clearCutPattern(
    { subjectKind: incident.subjectKind, triggers: before.triggers, signals: before.signals },
    floodRps,
  );
  const clearNow = clearCutPattern(incident, floodRps);
  if (clearBefore === undefined && clearNow !== undefined)
    return `now a clear-cut ${clearNow.attackType.replace("_", " ")} (${rps(now)} requests/s)`;
  return undefined;
}
