import { agent, structuredOutput, type OmegaAgent } from "@future-agi/omega-core";
import { analysisSchema, type Analysis } from "@night-watch/shared";
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from "../models/untrusted.js";
import type { SubjectKind } from "../sentinel/aggregate.js";
import type { Trigger } from "../sentinel/detect.js";
import type { IncidentSignals } from "../sentinel/signals.js";

export const ANALYST_ID = "analyst";

export const ANALYST_INSTRUCTIONS = `You are the Analyst on Night Watch, which guards a small online print shop overnight.
You get the numbers for one incident: traffic from one visitor, or from one shared address (many
students can share a campus address). Decide whether it is an attack or a real rush of people.

Signals: rps is requests per second over window_seconds. browse_share is the share of visitors whose
requests follow the normal journey (shops, login, upload, order). journey_stages counts which of
those four stages appear. decoy_hits are requests for pages no real customer asks for, and
decoy_key_uses are requests carrying a fake key that only appears inside those pages.
failed_logins are wrong passwords. user_agent says whether requests came from browsers or scripts.

Rules of thumb: many visitors on normal journeys from browsers is a real rush. One script hitting one
page very fast is a flood. Decoy pages or many missing pages is a scan. Many failed logins is password
guessing. If the numbers do not clearly point one way, say unclear: that is always safe.

Answer with verdict (attack, real_rush or unclear), confidence from 0 to 1, attack_type (flood, scan,
password_guessing, other, or null when it is not an attack) and evidence: one or two plain sentences
for a morning report, citing the numbers. Never invent numbers.

${UNTRUSTED_DATA_RULE}`;

/** The Analyst: an Omega agent with no tools whose answer must match the analysis schema. */
export function analystAgent(modelId: string): OmegaAgent {
  return agent({
    id: ANALYST_ID,
    name: "Analyst",
    instructions: ANALYST_INSTRUCTIONS,
    model: modelId,
    tools: [],
    output: structuredOutput(analysisSchema, { description: "The verdict on one incident." }),
  });
}

export interface AnalystIncident {
  readonly subjectKind: SubjectKind;
  readonly triggers: readonly Trigger[];
  readonly signals: IncidentSignals;
}

/**
 * The Analyst's input: the incident's numbers as compact JSON inside an untrusted data block. No
 * IDs, raw logs or secrets; the top path is the only attacker-chosen text, and it stays data.
 */
export function analystInput(incident: AnalystIncident): string {
  return wrapUntrusted("Judge this incident.", {
    subject: incident.subjectKind,
    flagged_for: incident.triggers,
    signals: incident.signals,
  });
}

const pct = (n: number): string => `${String(Math.round(n * 100))}%`;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * The user agent is only a weak hint: anyone can send a browser's. A script-like one adds a little
 * confidence; a browser one takes none away.
 */
function userAgentHint(userAgent: AnalystIncident["signals"]["user_agent"]): number {
  return userAgent === "script" || userAgent === "unknown" ? 0.05 : 0;
}

/** One busy source hammering one path with no shop journey: a flood, whatever its user agent. */
function looksLikeFlood(incident: AnalystIncident): boolean {
  const s = incident.signals;
  const fast =
    incident.triggers.includes("high_rate") ||
    incident.triggers.includes("busy_address") ||
    s.rps >= 3;
  const onePath = s.top_path_share >= 0.8;
  const noJourney = s.journey_stages <= 1 || s.journey_visitors === 0;
  const oneSource =
    s.top_visitor_share >= 0.8 || (incident.subjectKind === "address" && s.browse_share < 0.3);
  return fast && onePath && noJourney && oneSource;
}

/** Many missing pages across many paths, off any shop journey: probing, even without decoys. */
function looksLikeProbing(incident: AnalystIncident): boolean {
  const s = incident.signals;
  return s.errors >= 10 && s.error_ratio >= 0.5 && s.distinct_paths >= 10 && s.journey_stages <= 1;
}

/**
 * A deterministic verdict from the numbers alone, used when no model is available, the call cap
 * is reached, or the model's answer could not be used. It judges the traffic's shape (rate, path
 * concentration, one source, no shop journey, failed logins, decoy and missing pages); the user
 * agent is only a weak hint, since floods and scanners often send a browser's. Cautious: it says
 * unclear unless the shape is clear.
 */
export function ruleBasedAnalysis(incident: AnalystIncident): Analysis {
  const s = incident.signals;
  const hint = userAgentHint(s.user_agent);
  if (s.decoy_hits > 0 || s.decoy_key_uses > 0) {
    // Using the fake key is deliberate: it only appears inside a decoy page.
    const clear = s.decoy_hits >= 2 || s.decoy_key_uses > 0 || s.error_ratio >= 0.3;
    return {
      verdict: "attack",
      confidence: round2(clear ? 0.9 : 0.6 + hint),
      attack_type: "scan",
      evidence: `Rules: ${String(s.decoy_hits)} decoy page hits, ${String(s.decoy_key_uses)} uses of the fake decoy key and ${String(s.errors)} errors in ${String(s.window_seconds)} s; no real customer asks for those pages.`,
    };
  }
  if (s.failed_logins >= 5 && s.failed_logins >= s.login_attempts * 0.8) {
    return {
      verdict: "attack",
      confidence: 0.85,
      attack_type: "password_guessing",
      evidence: `Rules: ${String(s.failed_logins)} of ${String(s.login_attempts)} logins failed in ${String(s.window_seconds)} s.`,
    };
  }
  if (incident.subjectKind === "address" && s.visitors >= 2 && s.browse_share >= 0.6) {
    return {
      verdict: "real_rush",
      confidence: s.user_agent === "browser" ? 0.8 : 0.7,
      attack_type: null,
      evidence: `Rules: ${String(s.visitors)} visitors, ${pct(s.browse_share)} on normal shop journeys (${s.user_agent} user agent).`,
    };
  }
  if (looksLikeProbing(incident)) {
    return {
      verdict: "attack",
      confidence: round2(0.75 + hint),
      attack_type: "scan",
      evidence: `Rules: ${String(s.errors)} errors (${pct(s.error_ratio)}) across ${String(s.distinct_paths)} paths in ${String(s.window_seconds)} s with no shop journey.`,
    };
  }
  if (looksLikeFlood(incident)) {
    const source =
      s.top_visitor_share >= 0.8
        ? `${pct(s.top_visitor_share)} from one visitor`
        : `${String(s.visitors)} visitors, ${pct(s.browse_share)} browsing`;
    return {
      verdict: "attack",
      confidence: round2(0.75 + hint),
      attack_type: "flood",
      evidence: `Rules: ${String(s.rps)} requests/s, ${pct(s.top_path_share)} on one path, ${source}, no shop journey (${s.user_agent} user agent).`,
    };
  }
  return {
    verdict: "unclear",
    confidence: 0.5,
    attack_type: null,
    evidence: `Rules: the numbers (${String(s.rps)} requests/s, ${String(s.visitors)} visitors, ${s.user_agent} user agent) do not clearly show an attack or a rush.`,
  };
}
