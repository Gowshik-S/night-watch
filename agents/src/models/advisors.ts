import { createOmega, type ModelProvider, type OmegaApp } from "@future-agi/omega-core";
import { analysisSchema, proposalSchema, type Analysis, type Proposal } from "@night-watch/shared";
import type { z } from "zod";
import {
  ANALYST_ID,
  analystAgent,
  analystInput,
  ruleBasedAnalysis,
  type AnalystIncident,
} from "../analyst/analyst.js";
import {
  COMMANDER_ID,
  commanderAgent,
  commanderInput,
  ruleBasedProposal,
} from "../commander/commander.js";
import type { PolicyThresholds } from "../config/thresholds.js";
import type { DecisionSource } from "../db/decisions.js";
import type { ModelBudget } from "./budget.js";

/** An agent's answer and where it came from; `note` says why the rules answered instead. */
export interface Advice<T> {
  readonly value: T;
  readonly source: DecisionSource;
  readonly note: string | undefined;
}

export interface AdvisorsOptions {
  /** The model both agents run on; undefined means rule-based answers only. */
  readonly provider: ModelProvider | undefined;
  /** Why there is no provider, for the decision notes. */
  readonly disabledReason?: string | undefined;
  readonly budget: ModelBudget;
  readonly policy: PolicyThresholds;
  /** Repair turns `runJson` may take after an invalid answer. Each counts against the cap. */
  readonly maxRepairs?: number;
}

export const DEFAULT_MAX_REPAIRS = 1;
const MAX_NOTE_DETAIL = 160;

function detail(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, " ").slice(0, MAX_NOTE_DETAIL);
}

/**
 * The two AI agents, Analyst and Commander, run through one Omega app with `runJson`. Every call
 * reserves its share of the model call cap first, and every answer is checked against its Zod
 * schema; whenever the model can't be used, a deterministic rule-based answer takes its place and
 * the note says so.
 */
export class Advisors {
  private readonly app: OmegaApp | undefined;
  private readonly maxRepairs: number;

  constructor(private readonly options: AdvisorsOptions) {
    this.maxRepairs = options.maxRepairs ?? DEFAULT_MAX_REPAIRS;
    const provider = options.provider;
    this.app =
      provider === undefined
        ? undefined
        : createOmega({
            providers: [provider],
            agents: [analystAgent(provider.id), commanderAgent(provider.id)],
          });
  }

  analyse(incidentId: number, incident: AnalystIncident): Promise<Advice<Analysis>> {
    return this.ask(ANALYST_ID, incidentId, analystInput(incident), analysisSchema, () =>
      ruleBasedAnalysis(incident),
    );
  }

  propose(
    incidentId: number,
    incident: AnalystIncident,
    analysis: Analysis,
  ): Promise<Advice<Proposal>> {
    return this.ask(
      COMMANDER_ID,
      incidentId,
      commanderInput(incident, analysis, this.options.policy),
      proposalSchema,
      () => ruleBasedProposal(analysis, this.options.policy),
    );
  }

  private async ask<T>(
    agentId: string,
    incidentId: number,
    input: string,
    schema: z.ZodType<T>,
    rules: () => T,
  ): Promise<Advice<T>> {
    const fallback = (why: string): Advice<T> => ({
      value: rules(),
      source: "rules",
      note: `${agentId}: ${why}; used the rule-based answer`,
    });
    if (this.app === undefined)
      return fallback(this.options.disabledReason ?? "no model configured");
    const reservation = this.options.budget.tryReserve(incidentId, agentId, 1 + this.maxRepairs);
    if (!reservation.ok) return fallback(reservation.reason);
    try {
      const result = await this.app.runJson(agentId, input, {
        maxRepairs: this.maxRepairs,
        includeRaw: true,
      });
      if (result.parsingError !== null)
        return fallback(`model answer was invalid (${detail(result.parsingError)})`);
      const checked = schema.safeParse(result.parsed);
      if (!checked.success)
        return fallback(`model answer failed the schema (${detail(checked.error)})`);
      return { value: checked.data, source: "model", note: undefined };
    } catch (error) {
      return fallback(`model call failed (${detail(error)})`);
    }
  }
}
