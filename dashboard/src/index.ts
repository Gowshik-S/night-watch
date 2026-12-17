/** The live, read-only dashboard. Phase 8 builds it with Vite and React. */
export const SERVICE_NAME = "dashboard";
export const DEFAULT_PORT = 3003;

/** The boxes of the pipeline graph, in the order an incident moves through them. */
export const PIPELINE_STAGES = [
  "Sentinel",
  "Analyst",
  "Commander",
  "Responder",
  "Fixer",
  "Judge",
  "Reporter",
] as const;

export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export function nextStage(stage: PipelineStage): PipelineStage | undefined {
  return PIPELINE_STAGES[PIPELINE_STAGES.indexOf(stage) + 1];
}
