/** The live, read-only dashboard: a read-only events API (server/) and the screen (web/). */
export { DEFAULT_PORT } from "./server/config.js";
export { SERVICE_NAME } from "./server/app.js";

/** The boxes of the pipeline graph, in the order an incident moves through them. */
export const PIPELINE_STAGES = [
  "Sentinel",
  "Analyst",
  "Commander",
  "Responder",
  "Fixer",
  "Judge",
  "PR",
  "Reporter",
] as const;

export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export function nextStage(stage: PipelineStage): PipelineStage | undefined {
  return PIPELINE_STAGES[PIPELINE_STAGES.indexOf(stage) + 1];
}
