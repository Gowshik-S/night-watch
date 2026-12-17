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

/**
 * A deterministic verdict from the numbers alone, used when no model is available, the call cap
 * is reached, or the model's answer could not be used. Cautious: it says unclear unless the
 * signals are clear.
 */
export function ruleBasedAnalysis(incident: AnalystIncident): Analysis {
  const s = incident.signals;
  if (s.decoy_hits > 0 || s.decoy_key_uses > 0) {
    return {
      verdict: "attack",
      confidence: 0.9,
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
  if (
    incident.subjectKind === "address" &&
    s.visitors >= 2 &&
    s.browse_share >= 0.6 &&
    s.user_agent === "browser"
  ) {
    return {
      verdict: "real_rush",
      confidence: 0.8,
      attack_type: null,
      evidence: `Rules: ${String(s.visitors)} visitors, ${String(Math.round(s.browse_share * 100))}% on normal shop journeys from browsers.`,
    };
  }
  if (
    s.journey_stages <= 1 &&
    s.top_path_share >= 0.8 &&
    s.user_agent !== "browser" &&
    s.top_visitor_share >= 0.8
  ) {
    return {
      verdict: "attack",
      confidence: 0.8,
      attack_type: "flood",
      evidence: `Rules: ${String(s.rps)} requests/s, ${String(Math.round(s.top_path_share * 100))}% on one path, from a ${s.user_agent} user agent with no shop journey.`,
    };
  }
  return {
    verdict: "unclear",
    confidence: 0.5,
    attack_type: null,
    evidence: `Rules: the numbers (${String(s.rps)} requests/s, ${String(s.visitors)} visitors, ${s.user_agent} user agent) do not clearly show an attack or a rush.`,
  };
}
