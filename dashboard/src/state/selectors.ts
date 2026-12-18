/** Read-only views of the screen state that the components show. Pure; the clock is a parameter. */
import { actionWords } from "./event-map.js";
import { IDLE_NODES } from "./ops.js";
import { TRAFFIC_BUCKET_MS } from "./traffic.js";
import type { DashboardState, FixView, IncidentView, LimitView, NodeStatuses } from "./types.js";

/** Limits and traps still running at `nowMs`, soonest expiry first. Expired ones drop off at once. */
export function activeLimits(state: DashboardState, nowMs: number): LimitView[] {
  return Object.values(state.limits)
    .filter((limit) => limit.expiresAtMs > nowMs)
    .sort((a, b) => a.expiresAtMs - b.expiresAtMs || a.key.localeCompare(b.key));
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** `m:ss` under an hour, `h:mm:ss` above; never negative. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${String(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${String(minutes)}:${pad(seconds)}`;
}

export function formatConfidence(confidence: number | null): string {
  return confidence === null ? "-" : `${String(Math.round(confidence * 100))}%`;
}

export function currentIncident(state: DashboardState): IncidentView | null {
  return state.currentIncidentId === null
    ? null
    : (state.incidents[state.currentIncidentId] ?? null);
}

export function currentFix(state: DashboardState): FixView | null {
  if (state.latestFixIncidentId === null) return null;
  return state.incidents[state.latestFixIncidentId]?.fix ?? null;
}

/** Node colours for the graph: the current incident's pipeline, plus the night-wide Reporter. */
export function pipelineStatuses(state: DashboardState): NodeStatuses {
  const nodes = currentIncident(state)?.nodes ?? IDLE_NODES;
  return { ...nodes, reporter: state.reporter };
}

/** "Commander proposed X; policy changed it to Y" when the policy overrode the AI. */
export function policyOverride(incident: IncidentView): string | null {
  const rules = incident.policyRules.length > 0 ? ` (${incident.policyRules.join(", ")})` : "";
  const { proposedAction, finalAction } = incident;
  if (proposedAction !== null && finalAction !== null && proposedAction !== finalAction) {
    return `Commander proposed ${actionWords(proposedAction)}; policy changed it to ${actionWords(finalAction)}${rules}`;
  }
  return incident.policyRules.length > 0 ? `Policy rules applied${rules}` : null;
}

export interface CrashBanner {
  readonly tone: "stopped" | "resumed";
  readonly title: string;
  readonly detail: string | null;
}

function stepLabel(step: string | null, index: number | null): string {
  if (index === null) return step ?? "unknown";
  return step === null ? String(index) : `${String(index)} (${step})`;
}

export function crashBanner(state: DashboardState): CrashBanner | null {
  const crash = state.crash;
  if (crash === null) return null;
  const incident = crash.incidentId === null ? null : `Incident ${String(crash.incidentId)}`;
  if (crash.phase === "stopped") {
    // No step: nothing was in the middle of a workflow when Night Watch stopped.
    const unknown = crash.step === null && crash.stepIndex === null;
    return {
      tone: "stopped",
      title: unknown
        ? "Stopped without a clean shutdown"
        : `Stopped at step ${stepLabel(crash.step, crash.stepIndex)}`,
      detail: incident,
    };
  }
  const total = crash.totalSteps === null ? "" : ` of ${String(crash.totalSteps)}`;
  return {
    tone: "resumed",
    title: `Picked up again from step ${stepLabel(crash.step, crash.stepIndex)}${total}`,
    detail: incident,
  };
}

const ATTACK_LABELS: Readonly<Record<string, string>> = {
  flood: "flood",
  scan: "scanner",
  password_guessing: "password guessing",
};

/**
 * What Night Watch thinks a wave is: the Analyst's verdict once there is one, before that Sentinel's
 * triggers (marked with "?"). This is Night Watch's view, never the traffic generator's truth.
 */
export function waveLabel(incident: IncidentView): string {
  if (incident.verdict === "real_rush") return "rush";
  if (incident.verdict === "attack") return ATTACK_LABELS[incident.attackType ?? ""] ?? "attack";
  if (incident.verdict !== null) return incident.verdict.replaceAll("_", " ");
  if (incident.triggers.includes("failed_logins")) return "password guessing?";
  if (incident.triggers.includes("decoy_hits") || incident.triggers.includes("many_errors"))
    return "scanner?";
  return "busy?";
}

export interface WaveSpan {
  readonly fromMs: number;
  readonly toMs: number;
  readonly label: string;
}

const toBucket = (ms: number): number => Math.floor(ms / TRAFFIC_BUCKET_MS) * TRAFFIC_BUCKET_MS;

/**
 * When an incident's traffic happened, on the chart's time base (log time, one point per second at
 * the start of that second). Sentinel's `first_seen_ms` is the end of the sliding window that first
 * crossed a threshold, so the traffic began a window earlier: the wave runs from the window's first
 * second to the second of the last evidence (`last_seen_ms`). Decision and event times (when the
 * agents got round to it) are only a fallback for incidents without Sentinel's times.
 */
export function waveTime(incident: IncidentView): { fromMs: number; toMs: number } {
  if (incident.firstSeenMs === null) {
    const fromMs = incident.openedAtMs;
    return { fromMs, toMs: Math.max(incident.closedAtMs ?? incident.lastEventMs, fromMs + 1000) };
  }
  const seen = toBucket(incident.firstSeenMs);
  const windowMs = Math.max(incident.windowMs ?? TRAFFIC_BUCKET_MS, TRAFFIC_BUCKET_MS);
  const fromMs = seen + TRAFFIC_BUCKET_MS - windowMs;
  const last = toBucket(Math.max(incident.lastSeenMs ?? seen, seen));
  return { fromMs, toMs: Math.max(last, fromMs + TRAFFIC_BUCKET_MS) };
}

/** One span per wave: incidents with the same label that overlap in time become one span. */
export function waveSpans(state: DashboardState): WaveSpan[] {
  const spans = Object.values(state.incidents)
    .map((incident) => ({ ...waveTime(incident), label: waveLabel(incident) }))
    .sort((a, b) => a.fromMs - b.fromMs || a.label.localeCompare(b.label));
  const merged: WaveSpan[] = [];
  for (const span of spans) {
    const index = merged.findIndex((m) => m.label === span.label && span.fromMs <= m.toMs);
    const match = merged[index];
    if (match === undefined) merged.push(span);
    else merged[index] = { ...match, toMs: Math.max(match.toMs, span.toMs) };
  }
  return merged;
}

/** Things a person should look at in the morning. */
export function needsYou(state: DashboardState): string[] {
  const items: string[] = [];
  for (const incident of Object.values(state.incidents)) {
    const label = `Incident ${String(incident.id)}`;
    if (incident.status === "escalated") items.push(`${label} was escalated to you`);
    if (incident.nodes.responder === "failed") items.push(`${label}: an action failed`);
    if (incident.fix?.status === "failed")
      items.push(`${label}: fix failed (${incident.fix.failure ?? "no reason given"})`);
    if (incident.fix?.status === "pr_opened" && incident.fix.prUrl !== null)
      items.push(`${label}: pull request waiting for your review`);
  }
  if (state.crash?.phase === "stopped") items.push("Night Watch stopped and has not resumed yet");
  if (state.reporter === "failed") items.push("The morning report was not delivered");
  return items;
}
