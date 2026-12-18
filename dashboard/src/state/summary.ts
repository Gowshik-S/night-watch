/** The night summary (morning report view), computed from a replayed state. Pure. */
import { needsYou } from "./selectors.js";
import type { DashboardState, FixStatus, NightCounters, ReportView } from "./types.js";

export interface FixSummary {
  readonly incidentId: number;
  readonly status: FixStatus;
  readonly weakness: string | null;
  readonly prUrl: string | null;
  readonly checksPassed: number;
  readonly checksTotal: number;
}

export interface NightSummary {
  readonly nightId: string;
  readonly firstEventMs: number | null;
  readonly lastEventMs: number | null;
  readonly counters: NightCounters;
  readonly verdicts: Readonly<Record<"attack" | "real_rush" | "unclear" | "undecided", number>>;
  readonly attackTypes: Readonly<Record<string, number>>;
  /** Real rushes Night Watch let through without slowing anyone down. */
  readonly rushesLetThrough: number;
  readonly fixes: readonly FixSummary[];
  readonly needsYou: readonly string[];
  readonly report: ReportView | null;
}

export function summarize(state: DashboardState, nightId: string): NightSummary {
  const verdicts = { attack: 0, real_rush: 0, unclear: 0, undecided: 0 };
  const attackTypes: Record<string, number> = {};
  let rushesLetThrough = 0;
  const fixes: FixSummary[] = [];
  for (const incident of Object.values(state.incidents)) {
    const verdict = incident.verdict;
    if (verdict === "attack" || verdict === "real_rush" || verdict === "unclear")
      verdicts[verdict] += 1;
    else verdicts.undecided += 1;
    if (verdict === "attack") {
      const type = incident.attackType ?? "other";
      attackTypes[type] = (attackTypes[type] ?? 0) + 1;
    }
    if (verdict === "real_rush" && incident.finalAction === "watch") rushesLetThrough += 1;
    if (incident.fix !== null) {
      fixes.push({
        incidentId: incident.id,
        status: incident.fix.status,
        weakness: incident.fix.weakness,
        prUrl: incident.fix.prUrl,
        checksPassed: incident.fix.checks.filter((c) => c.passed).length,
        checksTotal: incident.fix.checks.length,
      });
    }
  }
  return {
    nightId,
    firstEventMs: state.firstEventMs,
    lastEventMs: state.lastEventMs,
    counters: state.counters,
    verdicts,
    attackTypes,
    rushesLetThrough,
    fixes,
    needsYou: needsYou(state),
    report: state.report,
  };
}
