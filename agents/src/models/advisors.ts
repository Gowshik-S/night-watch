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
import { applyEvidenceFloor } from "../analyst/floor.js";
import type { AnalysisSource, DecisionSource } from "../db/decisions.js";
import type { ModelBudget } from "./budget.js";

/** An agent's answer and where it came from; `note` says why the rules answered instead. */
export interface Advice<T, S extends AnalysisSource = DecisionSource> {
  readonly value: T;
  readonly source: S;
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
  /**
   * Retries of a model request after a transient failure (5xx, reset connection). Omega retries 3
   * times by default; it is set explicitly here and every retry counts against the cap.
   */
  readonly modelRetries?: number;
  /** Backoff between those retries (tests shorten it). */
  readonly retryDelayMs?: number;
  /** The longest one agent's answer (repairs and retries included) may take. */
  readonly timeoutMs?: number;
  /**
   * Aborted at shutdown. A call in flight may still finish within `shutdownGraceMs`, so a drain
   * ends the step at its checkpoint; after that it stops, and the step fails instead of deciding
   * by rules (it runs again after the restart).
   */
  readonly signal?: AbortSignal;
  /** How long after `signal` aborts a call in flight may go on (default 0: it stops at once). */
  readonly shutdownGraceMs?: number;
}

export const DEFAULT_MAX_REPAIRS = 1;
export const DEFAULT_MODEL_RETRIES = 0;
export const DEFAULT_MODEL_TIMEOUT_MS = 30_000;

/** Model requests one answer may make in the worst case: each turn, and each turn's retries. */
export function unitsPerAnswer(maxRepairs: number, modelRetries: number): number {
  return (1 + maxRepairs) * (1 + modelRetries);
}
const MAX_NOTE_DETAIL = 160;

/**
 * A signal that aborts `graceMs` after `signal` does (with its reason): the shutdown as model
 * calls see it, so a drain lets the step in flight finish first.
 */
export function afterGrace(signal: AbortSignal, graceMs: number): AbortSignal {
  if (graceMs <= 0) return signal;
  const controller = new AbortController();
  const start = (): void => {
    setTimeout(() => {
      controller.abort(signal.reason);
    }, graceMs).unref();
  };
  if (signal.aborted) start();
  else signal.addEventListener("abort", start, { once: true });
  return controller.signal;
}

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
  private readonly units: number;
  private readonly timeoutMs: number;
  private readonly shutdown: AbortSignal | undefined;

  constructor(private readonly options: AdvisorsOptions) {
    this.shutdown =
      options.signal === undefined
        ? undefined
        : afterGrace(options.signal, options.shutdownGraceMs ?? 0);
    this.maxRepairs = options.maxRepairs ?? DEFAULT_MAX_REPAIRS;
    const retries = options.modelRetries ?? DEFAULT_MODEL_RETRIES;
    this.units = unitsPerAnswer(this.maxRepairs, retries);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
    const provider = options.provider;
    const delay = options.retryDelayMs ?? 2_000;
    this.app =
      provider === undefined
        ? undefined
        : createOmega({
            providers: [provider],
            agents: [analystAgent(provider.id), commanderAgent(provider.id)],
            // Explicit, so the cap reserves exactly what a call can spend.
            modelRetry:
              retries === 0
                ? false
                : { maxRetries: retries, baseDelayMs: delay, maxDelayMs: delay * 4 },
          });
  }

  /**
   * The Analyst's verdict. The rule-based analysis is always worked out alongside the model's: on
   * a clear-cut measured flood or password guessing, its confidence is a floor the model's answer
   * can't go below (`model+rules_floor`, with a note; see analyst/floor.ts).
   */
  async analyse(
    incidentId: number,
    incident: AnalystIncident,
  ): Promise<Advice<Analysis, AnalysisSource>> {
    const advice = await this.ask(
      ANALYST_ID,
      incidentId,
      analystInput(incident),
      analysisSchema,
      () => ruleBasedAnalysis(incident),
    );
    if (advice.source !== "model") return advice;
    const floor = applyEvidenceFloor(advice.value, incident, this.options.policy.clearCutFloodRps);
    return floor.floored
      ? { value: floor.analysis, source: "model+rules_floor", note: floor.note }
      : advice;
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
      () => ruleBasedProposal(analysis, this.options.policy, incident.signals.ssh !== undefined),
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
    const reservation = this.options.budget.tryReserve(incidentId, agentId, this.units);
    if (!reservation.ok) return fallback(reservation.reason);
    const shutdown = this.shutdown;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      const result = await this.app.runJson(agentId, input, {
        maxRepairs: this.maxRepairs,
        includeRaw: true,
        signal: shutdown === undefined ? timeout : AbortSignal.any([timeout, shutdown]),
      });
      if (result.parsingError !== null)
        return fallback(`model answer was invalid (${detail(result.parsingError)})`);
      const checked = schema.safeParse(result.parsed);
      if (!checked.success)
        return fallback(`model answer failed the schema (${detail(checked.error)})`);
      return { value: checked.data, source: "model", note: undefined };
    } catch (error) {
      // Shutting down: fail the step, so the incident is decided after the restart, not by rules now.
      if (shutdown?.aborted === true) throw error;
      if (timeout.aborted)
        return fallback(`model call timed out after ${String(this.timeoutMs)} ms`);
      return fallback(`model call failed (${detail(error)})`);
    }
  }
}
