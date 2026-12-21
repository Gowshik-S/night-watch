import { tool, type ToolDefinition } from "@future-agi/omega-core";
import { analysisSchema } from "@night-watch/shared";
import { z } from "zod";
import { ANALYSIS_SOURCES } from "../db/decisions.js";
import { pause } from "../log.js";
import { analyseStep, decideStep, respondStep, type StepDeps } from "./steps.js";

export const ANALYSE_TOOL = "nw_analyse_incident";
export const DECIDE_TOOL = "nw_decide_action";
export const RESPOND_TOOL = "nw_respond";

const analysedSchema = z.strictObject({
  incident_id: z.int().positive(),
  revision: z.int().positive(),
  analysis: analysisSchema,
  source: z.enum(ANALYSIS_SOURCES),
  note: z.string().nullable(),
});

/**
 * The workflow's tool steps. analyse and decide change nothing outside Night Watch's own records,
 * so they are marked idempotent and the durable tool journal lets them run again after a crash: a
 * re-run of analyse only asks again, and decide returns the decision already recorded for that
 * incident revision. respond calls the demo shop, so it is NOT marked idempotent: after a kill in
 * the middle of it, Omega refuses to run it blind (fail-closed), and the runner first settles the
 * shop's state from the Responder's "starting" records (see runner.ts, `afterIndeterminate`).
 */
export function incidentTools(
  deps: StepDeps,
  stepDelayMs = 0,
  drain?: AbortSignal,
): ToolDefinition[] {
  // Demo only: each step takes at least this long, so the plug can be pulled in the middle of it.
  // A drain (SIGTERM) cuts the wait short, so a shutdown is never held up by it.
  const delay = (): Promise<void> =>
    stepDelayMs > 0 ? pause(stepDelayMs, drain) : Promise.resolve();
  const analyse = tool({
    name: ANALYSE_TOOL,
    description:
      "Night Watch Analyst: verdict on one incident's numbers (attack, real_rush or unclear).",
    schema: z.strictObject({ incident_id: z.int().positive() }),
    annotations: { idempotent: true },
    execute: async ({ incident_id }) => {
      await delay();
      const analysed = await analyseStep(deps, incident_id);
      return { ...analysed, analysis: { ...analysed.analysis } };
    },
  });
  const decide = tool({
    name: DECIDE_TOOL,
    description: "Night Watch Commander inside fixed rules: one final action for the incident.",
    schema: z.strictObject({ analysed: analysedSchema }),
    annotations: { idempotent: true },
    execute: async ({ analysed }) => {
      await delay();
      const decision = await decideStep(deps, analysed);
      return {
        decision_id: decision.id,
        incident_id: decision.incidentId,
        verdict: decision.analysis.verdict,
        final_action: decision.finalAction,
        duration_seconds: decision.finalDurationSeconds,
        policy_rules: [...decision.policyRules],
        reason: decision.reason,
      };
    },
  });
  const respond = tool({
    name: RESPOND_TOOL,
    description:
      "Night Watch Responder: applies the final action to the demo shop, once per action ID.",
    schema: z.strictObject({ decision_id: z.int().positive() }),
    annotations: { idempotent: false, destructive: false },
    execute: async ({ decision_id }) => {
      await delay();
      const result = await respondStep(deps, decision_id);
      return {
        decision_id: result.decisionId,
        action: result.action,
        actions: result.actions.map((a) => ({
          action_id: a.actionId,
          target: a.target,
          status: a.status,
        })),
      };
    },
  });
  return [analyse, decide, respond];
}
