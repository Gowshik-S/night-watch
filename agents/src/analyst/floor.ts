import { MAX_EVIDENCE_CHARS, type Analysis, type AttackType } from "@night-watch/shared";
import { ruleBasedAnalysis, type AnalystIncident } from "./analyst.js";

/** A pattern the rules can measure so clearly that their confidence is a floor. */
export interface ClearCut {
  readonly attackType: Extract<AttackType, "flood" | "password_guessing">;
  /** The rule-based verdict behind it (always an attack of `attackType`). */
  readonly rules: Analysis;
}

/** Share of the requests on the busiest path, and the most paths, for "concentrated on few paths". */
export const CLEAR_CUT_TOP_PATH_SHARE = 0.8;
export const CLEAR_CUT_MAX_PATHS = 3;

/**
 * Whether the incident is one visitor's clear-cut flood or password guessing. Pure. Never for an
 * SSH incident (its own rules decide), never with more than one visitor behind the subject (a
 * shared address), never when any visitor is on a normal shop journey (a real rush's signal), and
 * only when the rule-based analysis itself says attack of that kind. A flood also needs the
 * visitor at `floodRps` or more on few paths. The user agent plays no part: anyone can send a
 * browser's.
 */
export function clearCutPattern(incident: AnalystIncident, floodRps: number): ClearCut | undefined {
  const s = incident.signals;
  if (s.ssh !== undefined || s.visitors !== 1 || s.journey_visitors > 0) return undefined;
  const rules = ruleBasedAnalysis(incident);
  if (rules.verdict !== "attack") return undefined;
  if (rules.attack_type === "password_guessing") return { attackType: rules.attack_type, rules };
  const fewPaths =
    s.distinct_paths <= CLEAR_CUT_MAX_PATHS && s.top_path_share >= CLEAR_CUT_TOP_PATH_SHARE;
  if (rules.attack_type === "flood" && s.rps >= floodRps && fewPaths)
    return { attackType: rules.attack_type, rules };
  return undefined;
}

export interface FlooredAnalysis {
  readonly analysis: Analysis;
  /** True when the rules' confidence replaced the model's (`model+rules_floor`). */
  readonly floored: boolean;
  /** Plain words for the decision notes when floored. */
  readonly note: string | undefined;
}

const pct = (n: number): string => `${String(Math.round(n * 100))}%`;

/**
 * The evidence floor: when the model calls a clear-cut pattern an attack, the final confidence is
 * max(model, rules). Pure. The model may raise confidence (its answer then stands as it is), but it
 * can't pull a measured flood or password guessing below the rules' confidence, such as because of
 * a browser user agent. A model verdict of `unclear` or `real_rush` stands: the safety rules (an
 * unclear verdict never blocks, a real rush is never blocked) decide it, never the floor.
 */
export function applyEvidenceFloor(
  model: Analysis,
  incident: AnalystIncident,
  floodRps: number,
): FlooredAnalysis {
  const unchanged: FlooredAnalysis = { analysis: model, floored: false, note: undefined };
  if (model.verdict !== "attack") return unchanged;
  const clear = clearCutPattern(incident, floodRps);
  if (clear === undefined || model.confidence >= clear.rules.confidence) return unchanged;
  const attackType = model.attack_type ?? clear.attackType;
  const evidence = `${model.evidence} ${clear.rules.evidence}`;
  return {
    analysis: {
      verdict: "attack",
      confidence: clear.rules.confidence,
      attack_type: attackType,
      evidence: evidence.slice(0, MAX_EVIDENCE_CHARS),
    },
    floored: true,
    note: `analyst: the model said attack/${model.attack_type ?? "unknown"} at ${pct(model.confidence)}, but the measured ${clear.attackType.replace("_", " ")} is clear-cut, so the rules' ${pct(clear.rules.confidence)} is the floor`,
  };
}
