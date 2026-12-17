import { tool, type ToolDefinition } from "@future-agi/omega-core";
import { analysisSchema } from "@night-watch/shared";
import { z } from "zod";
import { DECISION_SOURCES } from "../db/decisions.js";
import { analyseStep, decideStep, respondStep, type StepDeps } from "./steps.js";

export const ANALYSE_TOOL = "nw_analyse_incident";
export const DECIDE_TOOL = "nw_decide_action";
export const RESPOND_TOOL = "nw_respond";

const analysedSchema = z.strictObject({
  incident_id: z.int().positive(),
  revision: z.int().positive(),
  analysis: analysisSchema,
  source: z.enum(DECISION_SOURCES),
  note: z.string().nullable(),
});

/**
 * The workflow's tool steps. Each is safe to run twice, so each is marked idempotent: a re-run of
 * analyse only asks again, decide returns the decision already recorded for that incident revision,
 * and respond skips actions whose action_id is already settled.
 */
export function incidentTools(deps: StepDeps): ToolDefinition[] {
  const analyse = tool({
    name: ANALYSE_TOOL,
    description:
      "Night Watch Analyst: verdict on one incident's numbers (attack, real_rush or unclear).",
    schema: z.strictObject({ incident_id: z.int().positive() }),
    annotations: { idempotent: true },
    execute: async ({ incident_id }) => {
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
    annotations: { idempotent: true },
    execute: async ({ decision_id }) => {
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
