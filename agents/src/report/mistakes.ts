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

/** Compares one incident with the waves that caused it. */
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
  const attackWaves = waves.filter((w) => w.expected === "attack");
  const limits = appliedLimits(view);
  const realTargets = limits.filter(
    (a) =>
      realWaves.some((w) => w.visitorIds.includes(a.target)) ||
      (attackWaves.length === 0 && !waves.some((w) => w.visitorIds.includes(a.target))),
  );
  const mistakes: Mistake[] = [];
  if (realTargets.length > 0) {
    const seconds = longestLimitSeconds(view, realTargets, records.events, nowMs);
    const verb = realTargets.some((a) => a.kind === "trap") ? "trapped" : "slowed down";
    mistakes.push({
      kind: "false_positive",
      incident_id: id,
      text: `I ${verb} ${String(realTargets.length)} real visitor(s) (${patterns(realWaves)}) for up to ${String(seconds)} s in incident #${String(id)}.`,
      visitors: realTargets.length,
      seconds,
    });
  } else if (latest.analysis.verdict === "attack" && attackWaves.length === 0) {
    mistakes.push({
      kind: "wrong_verdict",
      incident_id: id,
      text: `I called incident #${String(id)} an attack, but it was ${patterns(realWaves)}; nobody was slowed down.`,
    });
  }
  const acted = limits.length > 0 || ACT_ON_ATTACK.has(latest.finalAction);
  if (attackWaves.length > 0 && !acted) {
    const why =
      latest.finalAction === "slow_down" || latest.finalAction === "trap"
        ? `I chose ${latest.finalAction}, but the limit never took effect`
        : `verdict ${latest.analysis.verdict}, action ${latest.finalAction}`;
    mistakes.push({
      kind: "false_negative",
      incident_id: id,
      text: `I let an attack through in incident #${String(id)} (${patterns(attackWaves)}): ${why}.`,
    });
  }
  return mistakes;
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
  return [...reasons].map(([reason, n]) => ({
    kind: "model_fallback" as const,
    incident_id: null,
    text: `${String(n)} agent answer(s) came from the rule-based fallback instead of the model: ${reason}.`,
  }));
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
  const scored = views.flatMap((v) => scoreIncident(v, wavesFor(v, truth, nowMs), records, nowMs));
  const unreadable: Mistake[] =
    truth.badLines > 0
      ? [
          {
            kind: "truth_unreadable",
            incident_id: null,
            text: `${String(truth.badLines)} line(s) of the traffic truth file couldn't be read, so scoring may be incomplete.`,
          },
        ]
      : [];
  return {
    basis: "truth",
    items: [...scored, ...missedWaves(views, truth, records, nowMs), ...own, ...unreadable],
  };
}
