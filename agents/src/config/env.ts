import { internalTokenProblem } from "@night-watch/shared";
import { z } from "zod";

/** Omega accepts any `vendor:model` string; it only checks the shape. We check it the same way. */
export const MODEL_SPEC_PATTERN = /^[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._/@-]*$/;
export const DEFAULT_MODEL = "anthropic:claude-haiku-5-5";

/** The API key variable Omega reads for each vendor prefix we expect to use. */
export const VENDOR_KEY_VARS: Readonly<Record<string, string>> = {
  anthropic: "ANTHROPIC_API_KEY",
  claude: "ANTHROPIC_API_KEY",
};

const intFrom = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const envSchema = z.object({
  NW_DB_PATH: z.string().min(1).default("data/night-watch.db"),
  NW_LOG_DIR: z.string().min(1).default("logs"),
  DEMO_SHOP_INTERNAL_URL: z.url({ protocol: /^https?$/ }).optional(),
  NW_INTERNAL_TOKEN: z.string().optional(),
  NW_MODEL: z
    .string()
    .regex(MODEL_SPEC_PATTERN, "must look like vendor:model, e.g. anthropic:claude-haiku-5-5")
    .default(DEFAULT_MODEL),
  NW_MODEL_CALLS_PER_INCIDENT: intFrom(8, 0, 1_000),
  NW_MODEL_CALLS_PER_HOUR: intFrom(200, 0, 100_000),
  NW_MODEL_TIMEOUT_MS: intFrom(30_000, 1_000, 600_000),
  NW_POLL_MS: intFrom(2_000, 100, 60_000),
  NW_WORKFLOW_CONCURRENCY: intFrom(4, 1, 64),
  NW_THRESHOLDS_FILE: z.string().optional(),
  NW_RUNS_DIR: z.string().min(1).default("runs"),
  NW_NIGHT_ID: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "letters, digits, dots, dashes and underscores only")
    .optional(),
  NW_TOOL_JOURNAL_PATH: z.string().min(1).optional(),
  NW_DEMO_STEP_PAUSE_MS: intFrom(0, 0, 60_000),
  NW_DEMO_STEP_DELAY_MS: intFrom(0, 0, 60_000),
  NW_TRAP_LOG_DIR: z.string().optional(),
});

export interface AgentsConfig {
  readonly dbPath: string;
  readonly logDir: string;
  /** Base URL of the demo shop's internal limits API; undefined turns the Responder's calls off. */
  readonly internalUrl: string | undefined;
  readonly internalToken: string | undefined;
  /** Why the token is unusable, or undefined when it is usable. */
  readonly internalTokenProblem: string | undefined;
  readonly model: string;
  /** Why no model is used (rule-based decisions only), or undefined when the model is usable. */
  readonly modelDisabledReason: string | undefined;
  readonly callsPerIncident: number;
  readonly callsPerHour: number;
  /** The longest one agent's answer may take before the rule-based answer is used. */
  readonly modelTimeoutMs: number;
  readonly pollMs: number;
  readonly concurrency: number;
  readonly thresholdsFile: string | undefined;
  /** Where each night's run log goes: `<runsDir>/<night-id>/night-watch.log`. */
  readonly runsDir: string;
  /** The night's folder name; undefined: the date the night started. */
  readonly nightId: string | undefined;
  /** Omega's durable tool journal file; undefined: beside the database. */
  readonly toolJournalPath: string | undefined;
  /** Demo only: a pause after each workflow step, so the plug can be pulled between steps. */
  readonly demoStepPauseMs: number;
  /** Demo only: the least time each workflow step takes, so the plug can be pulled mid-step. */
  readonly demoStepDelayMs: number;
  /** Phase 5: folder holding the trap app's trap.jsonl (read-only); undefined skips it. */
  readonly trapLogDir: string | undefined;
}

/** Reads the agents' settings from environment variables. Empty values count as unset. */
export function readAgentsConfig(env: NodeJS.ProcessEnv): AgentsConfig {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const parsed = envSchema.parse(present);
  // Same rule as the demo shop: a short or placeholder token is treated as missing.
  const tokenProblem = internalTokenProblem(parsed.NW_INTERNAL_TOKEN);
  const vendor = parsed.NW_MODEL.split(":", 1)[0] ?? "";
  const keyVar = VENDOR_KEY_VARS[vendor];
  const modelDisabledReason =
    keyVar !== undefined && present[keyVar] === undefined
      ? `${keyVar} is not set, so decisions use the rule-based fallback`
      : undefined;
  return {
    dbPath: parsed.NW_DB_PATH,
    logDir: parsed.NW_LOG_DIR,
    internalUrl: parsed.DEMO_SHOP_INTERNAL_URL,
    internalToken: tokenProblem === undefined ? parsed.NW_INTERNAL_TOKEN?.trim() : undefined,
    internalTokenProblem: tokenProblem,
    model: parsed.NW_MODEL,
    modelDisabledReason,
    callsPerIncident: parsed.NW_MODEL_CALLS_PER_INCIDENT,
    callsPerHour: parsed.NW_MODEL_CALLS_PER_HOUR,
    modelTimeoutMs: parsed.NW_MODEL_TIMEOUT_MS,
    pollMs: parsed.NW_POLL_MS,
    concurrency: parsed.NW_WORKFLOW_CONCURRENCY,
    thresholdsFile: parsed.NW_THRESHOLDS_FILE,
    runsDir: parsed.NW_RUNS_DIR,
    nightId: parsed.NW_NIGHT_ID,
    toolJournalPath: parsed.NW_TOOL_JOURNAL_PATH,
    demoStepPauseMs: parsed.NW_DEMO_STEP_PAUSE_MS,
    demoStepDelayMs: parsed.NW_DEMO_STEP_DELAY_MS,
    trapLogDir: parsed.NW_TRAP_LOG_DIR,
  };
}
