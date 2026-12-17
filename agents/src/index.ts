import { createId } from "@future-agi/omega-core";

/** The Night Watch agent team. Phase 3 builds the agents themselves on Omega. */
export const SERVICE_NAME = "agents";
export const DEFAULT_PORT = 3002;

export interface AgentRole {
  readonly name: string;
  /** Whether a model does the thinking. */
  readonly usesAi: boolean;
  /** Whether it changes anything outside Night Watch's own records. */
  readonly takesActions: boolean;
}

export const AGENT_TEAM = [
  { name: "Sentinel", usesAi: false, takesActions: false },
  { name: "Analyst", usesAi: true, takesActions: false },
  { name: "Commander", usesAi: true, takesActions: false },
  { name: "Responder", usesAi: false, takesActions: true },
  { name: "Fixer", usesAi: true, takesActions: false },
  { name: "Judge", usesAi: false, takesActions: true },
  { name: "Reporter", usesAi: true, takesActions: false },
] as const satisfies readonly AgentRole[];

/** The golden rule: AI agents only recommend, plain code takes every action. */
export function followsGoldenRule(team: readonly AgentRole[]): boolean {
  return team.every((agent) => !(agent.usesAi && agent.takesActions));
}

/** A new incident ID, made with Omega's own ID helper (`incident_<uuid>`). */
export function newIncidentId(): string {
  return createId("incident");
}
