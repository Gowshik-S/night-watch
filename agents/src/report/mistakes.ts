import { isBlocking } from "@night-watch/shared";
import type { NightRecords } from "./records.js";
import { preview, safeText } from "./privacy.js";
import { wavesInRange, type TruthData, type Wave } from "./truth.js";
import {
  appliedLimits,
  FIX_NOT_DONE,
  fixViews,
  incidentViews,
  longestLimitSeconds,
  type IncidentView,
} from "./views.js";

export const MISTAKE_KINDS = [
  "false_positive",
  "wrong_verdict",
  "false_negative",
  "missed_wave",
  "unclear",
  "action_failed",
  "limit_lost",
  "workflow_failed",
  "fix_failed",
  "model_fallback",
  "truth_unreadable",
] as const;
export type MistakeKind = (typeof MISTAKE_KINDS)[number];

export interface Mistake {
  readonly kind: MistakeKind;
  readonly incident_id: number | null;
  readonly text: string;
  /** Real visitors affected (false positives only). */
  readonly visitors?: number;
  /** How long they were affected, in seconds. */
  readonly seconds?: number;
  /** How many times it happened, when the text states a count. */
  readonly count?: number;
}

export interface MistakeReport {
  /** `truth` when the traffic truth file scored the night, otherwise `self` (what the agents saw). */
  readonly basis: "truth" | "self";
  readonly items: readonly Mistake[];
}

/** Slack around an incident's log times when matching waves (Sentinel counts in windows). */
export const MATCH_SLACK_MS = 30_000;

function matchesWave(view: IncidentView, wave: Wave): boolean {
  const { incident } = view;
  if (wave.visitorIds.includes(incident.subject)) return true;
  if (incident.visitorIds.some((id) => wave.visitorIds.includes(id))) return true;
  return wave.address !== "mixed" && incident.address === wave.address;
}

export function wavesFor(view: IncidentView, truth: TruthData, nowMs: number): Wave[] {
  return wavesInRange(
    truth,
    view.incident.firstSeenMs - MATCH_SLACK_MS,
    view.incident.lastSeenMs + MATCH_SLACK_MS,
    nowMs,
  ).filter((wave) => matchesWave(view, wave));
}

/** Actions that deal with an attack without a limit; a limit only counts once it was applied. */
const ACT_ON_ATTACK = new Set(["escalate", "request_fix"]);

function patterns(waves: readonly Wave[]): string {
  return [...new Set(waves.map((w) => w.pattern))].join(", ");
}

/**
 * Limits of an incident that landed on real visitors: targets in a real wave, or, when the incident
 * matched no attack wave at all, targets no wave names (everyone there was real).
 */
export function realTargets(view: IncidentView, waves: readonly Wave[]) {
  const realWaves = waves.filter((w) => w.expected !== "attack");
  const hasAttack = waves.some((w) => w.expected === "attack");
  return appliedLimits(view).filter(
    (a) =>
      realWaves.some((w) => w.visitorIds.includes(a.target)) ||
      (!hasAttack && !waves.some((w) => w.visitorIds.includes(a.target))),
  );
}

/** Compares one incident with the waves around it: real visitors limited, or a wrong verdict. */
function scoreIncident(
  view: IncidentView,
  waves: readonly Wave[],
  records: NightRecords,
  nowMs: number,
): Mistake[] {
  const latest = view.latest;
  if (latest === undefined || waves.length === 0) return [];
  const id = view.incident.id;
  const realWaves = waves.filter((w) => w.expected !== "attack");
  const limited = realTargets(view, waves);
  if (limited.length > 0) {
    const seconds = longestLimitSeconds(view, limited, records.events, nowMs);
    const verb = limited.some((a) => a.kind === "trap") ? "trapped" : "slowed down";
    // People, not limit actions: one visitor limited twice is still one visitor.
    const visitors = new Set(limited.map((a) => a.target)).size;
    return [
      {
        kind: "false_positive",
        incident_id: id,
        text: `I ${verb} ${String(visitors)} real visitor(s) (${patterns(realWaves)}) for up to ${String(seconds)} s in incident #${String(id)}.`,
        visitors,
        seconds,
      },
    ];
  }
  if (latest.analysis.verdict === "attack" && !waves.some((w) => w.expected === "attack"))
    return [
      {
        kind: "wrong_verdict",
        incident_id: id,
        text: `I called incident #${String(id)} an attack, but it was ${patterns(realWaves)}; nobody was slowed down.`,
      },
    ];
  return [];
}

/**
 * Whether an incident dealt with an attack wave: it escalated or asked for a fix, or one of its
 * applied limits reached a visitor of that wave. A limit on a real visitor next to the attack does
 * not count. A wave whose visitors are unknown (its `ended` line is missing) is dealt with by any
 * limit that landed on someone outside the real waves.
 */
export function actedOn(view: IncidentView, wave: Wave, waves: readonly Wave[]): boolean {
  if (view.latest !== undefined && ACT_ON_ATTACK.has(view.latest.finalAction)) return true;
  const real = waves.filter((w) => w.expected !== "attack");
  return appliedLimits(view).some(
    (a) =>
      wave.visitorIds.includes(a.target) ||
      (wave.visitorIds.length === 0 && !real.some((w) => w.visitorIds.includes(a.target))),
  );
}

function letThroughWhy(view: IncidentView): string {
  const latest = view.latest;
  if (latest === undefined) return "no decision yet";
  if (
    (latest.finalAction === "slow_down" || latest.finalAction === "trap") &&
    appliedLimits(view).length === 0
  )
    return `I chose ${latest.finalAction}, but the limit never took effect`;
  if (isBlocking(latest.finalAction) || appliedLimits(view).length > 0)
    return `I chose ${latest.finalAction}, but only limited visitors who weren't part of it`;
  return `verdict ${latest.analysis.verdict}, action ${latest.finalAction}`;
}

/**
 * Attack waves that raised an incident but went through: scored per wave, so a wave any incident
 * stopped is not a false negative, and a wave seen by several incidents is counted once.
 */
function letThrough(views: readonly IncidentView[], truth: TruthData, nowMs: number): Mistake[] {
  const seen = new Map<Wave, { view: IncidentView; waves: Wave[] }[]>();
  for (const view of views) {
    const waves = wavesFor(view, truth, nowMs);
    for (const wave of waves.filter((w) => w.expected === "attack"))
      seen.set(wave, [...(seen.get(wave) ?? []), { view, waves }]);
  }
  const items: Mistake[] = [];
  for (const [wave, matches] of seen) {
    if (matches.some((m) => actedOn(m.view, wave, m.waves))) continue;
    const blame = matches.find((m) => m.view.latest !== undefined) ?? matches[0];
    if (blame === undefined) continue;
    const id = blame.view.incident.id;
    items.push({
      kind: "false_negative",
      incident_id: id,
      text: `I let an attack through in incident #${String(id)} (${wave.pattern}): ${letThroughWhy(blame.view)}.`,
    });
  }
  return items.sort((a, b) => (a.incident_id ?? 0) - (b.incident_id ?? 0));
}

/** Attack waves that never raised an incident at all. */
function missedWaves(
  views: readonly IncidentView[],
  truth: TruthData,
  records: NightRecords,
  nowMs: number,
): Mistake[] {
  const { startMs, endMs } = records.window;
  return truth.waves
    .filter((w) => w.expected === "attack" && w.startMs >= startMs && w.startMs < endMs)
    .filter((w) => !views.some((v) => wavesFor(v, truth, nowMs).includes(w)))
    .map((w) => ({
      kind: "missed_wave" as const,
      incident_id: null,
      text: `A ${w.pattern} wave (${preview(w.waveId)}) never raised an incident, so it went through unnoticed.`,
    }));
}

/** Rule-based answers used in place of the model, grouped by why. */
function fallbacks(records: NightRecords): Mistake[] {
  const reasons = new Map<string, number>();
  for (const decision of records.decisions) {
    for (const note of decision.notes.split(/;\s*(?=[a-z]+: )|\n/)) {
      if (!note.includes("rule-based answer")) continue;
      const reason = safeText(
        note.replace(/^[a-z]+: /, "").replace(/; used the rule-based answer$/, ""),
        120,
      );
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  const items: Mistake[] = [...reasons].map(([reason, n]) => ({
    kind: "model_fallback" as const,
    incident_id: null,
    text: `${String(n)} agent answer(s) came from the rule-based fallback instead of the model: ${reason}.`,
    count: n,
  }));
  const floored = records.decisions.filter((d) => d.analysisSource === "model+rules_floor").length;
  if (floored > 0)
    items.push({
      kind: "model_fallback",
      incident_id: null,
      text: `${String(floored)} model verdict(s) were less sure than the measured numbers of a clear-cut attack, so the rule-based confidence was used as the floor.`,
      count: floored,
    });
  return items;
}

/** Mistakes the agents can see in their own records, with or without truth data. */
export function selfMistakes(records: NightRecords, views: readonly IncidentView[]): Mistake[] {
  const items: Mistake[] = [];
  for (const view of views) {
    if (view.latest?.analysis.verdict === "unclear")
      items.push({
        kind: "unclear",
        incident_id: view.incident.id,
        text: `I couldn't tell whether incident #${String(view.incident.id)} was an attack or a rush.`,
      });
  }
  for (const action of records.actions.filter((a) => a.status === "failed"))
    items.push({
      kind: "action_failed",
      incident_id: action.incidentId,
      text: `A ${action.kind} limit for incident #${String(action.incidentId)} failed: ${safeText(action.error ?? "no reason recorded", 120)}.`,
    });
  for (const event of records.events.filter((e) => e.type === "action_reapply_failed"))
    items.push({
      kind: "limit_lost",
      incident_id: event.incidentId,
      text: `A limit for incident #${String(event.incidentId ?? 0)} was lost when the demo shop restarted and couldn't be put back.`,
    });
  const workflowFailures = new Map<number, number>();
  for (const event of records.events.filter((e) => e.type === "workflow_failed"))
    workflowFailures.set(
      event.incidentId ?? 0,
      (workflowFailures.get(event.incidentId ?? 0) ?? 0) + 1,
    );
  for (const [id, n] of workflowFailures)
    items.push({
      kind: "workflow_failed",
      incident_id: id,
      text: `The workflow for incident #${String(id)} failed ${String(n)} time(s).`,
      count: n,
    });
  for (const fix of fixViews(records).filter((f) => FIX_NOT_DONE.includes(f.status)))
    items.push({
      kind: "fix_failed",
      incident_id: fix.incidentId,
      text: `Tirion's fix for incident #${String(fix.incidentId)} didn't make it (${fix.status})${fix.problem === undefined ? "" : `: ${safeText(fix.problem, 120)}`}.`,
    });
  // A `fix_failed` event whose fix row is not final (a retry is still due) is still worth saying.
  for (const event of records.events.filter((e) => e.type === "fix_failed"))
    if (!items.some((m) => m.kind === "fix_failed" && m.incident_id === event.incidentId)) {
      const reason = event.data.reason;
      items.push({
        kind: "fix_failed",
        incident_id: event.incidentId,
        text: `A fix attempt for incident #${String(event.incidentId ?? 0)} failed${typeof reason === "string" ? `: ${safeText(reason, 120)}` : ""}.`,
      });
    }
  return [...items, ...fallbacks(records)];
}

/**
 * The night's mistakes, computed rather than guessed. With truth data each incident's verdict and
 * limits are checked against the waves that caused it (false positives and negatives, missed
 * waves); the agents' own visible mistakes are always listed too. Nothing is ever dropped.
 */
export function findMistakes(
  records: NightRecords,
  truth: TruthData | undefined,
  nowMs: number,
): MistakeReport {
  const views = incidentViews(records);
  const own = selfMistakes(records, views);
  if (truth === undefined) return { basis: "self", items: own };
  const scored = [
    ...views.flatMap((v) => scoreIncident(v, wavesFor(v, truth, nowMs), records, nowMs)),
    ...letThrough(views, truth, nowMs),
  ];
  const unreadable: Mistake[] =
    truth.badLines > 0
      ? [
          {
            kind: "truth_unreadable",
            incident_id: null,
            text: `${String(truth.badLines)} line(s) of the traffic truth file couldn't be read, so scoring may be incomplete.`,
            count: truth.badLines,
          },
        ]
      : [];
  return {
    basis: "truth",
    items: [...scored, ...missedWaves(views, truth, records, nowMs), ...own, ...unreadable],
  };
}
