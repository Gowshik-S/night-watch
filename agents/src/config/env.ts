import { AddressRanges, internalTokenProblem } from "@night-watch/shared";
import { z } from "zod";
import { CLAUDE_CODE_VENDOR, findClaudeBinary, type ClaudeLookup } from "../models/claude-cli.js";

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
  NW_CLAUDE_BIN: z.string().optional(),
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
  NW_TRAP_RETENTION_HOURS: intFrom(24, 1, 24 * 30),
  NW_DRAIN_GRACE_MS: intFrom(20_000, 0, 600_000),
  NW_SSH_TRAP_LOG_DIR: z.string().optional(),
  NW_SSH_TRAP_INTERNAL_URL: z.url({ protocol: /^https?$/ }).optional(),
  NW_TEST_CRASH_POINT: z
    .enum(["sentinel_before_cursor_save", "responder_after_shop_put"])
    .optional(),
  NODE_ENV: z.string().optional(),
});

/** Test only: where the process kills itself with SIGKILL (the crash test's precise windows). */
export type CrashPoint = NonNullable<z.infer<typeof envSchema>["NW_TEST_CRASH_POINT"]>;

const DEMO_SETTINGS = [
  "NW_DEMO_STEP_PAUSE_MS",
  "NW_DEMO_STEP_DELAY_MS",
  "NW_TEST_CRASH_POINT",
] as const;

export interface AgentsConfig {
  readonly dbPath: string;
  readonly logDir: string;
  /** Base URL of the demo shop's internal limits API; undefined turns the Responder's calls off. */
  readonly internalUrl: string | undefined;
  readonly internalToken: string | undefined;
  /** Why the token is unusable, or undefined when it is usable. */
  readonly internalTokenProblem: string | undefined;
  readonly model: string;
  /**
   * How model calls are made: `api` through Omega's own vendor provider (an API key), or
   * `claude-code` through the signed-in `claude` CLI on this machine (the Claude plan, no key).
   */
  readonly modelBackend: ModelBackend;
  /** The `claude` binary found at start-up (claude-code backend only). */
  readonly claudeBin: string | undefined;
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
  /** How long copied trap requests are kept before they are deleted (1 hour to 30 days). */
  readonly trapRetentionHours: number;
  /**
   * After SIGTERM, how long a model call in flight may still take: the drain lets running steps
   * finish and pause at their checkpoint; only after this grace is the call itself aborted.
   */
  readonly drainGraceMs: number;
  /** Test only: where the process kills itself (refused in production). */
  readonly testCrashPoint: CrashPoint | undefined;
  /** The SSH watch: the decoy's log folder (read-only); undefined turns the SSH watch off. */
  readonly sshLogDir: string | undefined;
  /** The ssh-trap's control API; undefined: blocks are recorded but can't be applied. */
  readonly sshTrapUrl: string | undefined;
  /** Addresses never blocked or counted (NW_SSH_ALLOWLIST; default Tailscale, loopback, private). */
  readonly sshAllowlist: AddressRanges;
}

export type ModelBackend = "api" | "claude-code";

/** The start-up line saying how the agents reach the model, or undefined when it is off. Pure. */
export function modelBackendNote(config: AgentsConfig): string | undefined {
  if (config.modelDisabledReason !== undefined) return undefined;
  return config.modelBackend === "claude-code"
    ? "model via Claude Code sign-in"
    : "model via API key";
}

const FALLBACK_SUFFIX = ", so decisions use the rule-based fallback";

/** The backend for `model`, the `claude` binary it needs, and why the model is off, if it is. */
function modelSetup(
  model: string,
  present: Readonly<Record<string, string | undefined>>,
  findClaude: (env: NodeJS.ProcessEnv) => ClaudeLookup,
): { backend: ModelBackend; claudeBin: string | undefined; reason: string | undefined } {
  const vendor = model.split(":", 1)[0] ?? "";
  if (vendor === CLAUDE_CODE_VENDOR) {
    const found = findClaude(present);
    return "bin" in found
      ? { backend: "claude-code", claudeBin: found.bin, reason: undefined }
      : { backend: "claude-code", claudeBin: undefined, reason: found.problem + FALLBACK_SUFFIX };
  }
  const keyVar = VENDOR_KEY_VARS[vendor];
  const reason =
    keyVar !== undefined && present[keyVar] === undefined
      ? `${keyVar} is not set${FALLBACK_SUFFIX}`
      : undefined;
  return { backend: "api", claudeBin: undefined, reason };
}

/** Demo and test settings that are on, as `NAME=value` (they slow or kill the process). Pure. */
export function demoSettingsOn(config: AgentsConfig): string[] {
  const on: string[] = [];
  if (config.demoStepPauseMs > 0)
    on.push(`NW_DEMO_STEP_PAUSE_MS=${String(config.demoStepPauseMs)}`);
  if (config.demoStepDelayMs > 0)
    on.push(`NW_DEMO_STEP_DELAY_MS=${String(config.demoStepDelayMs)}`);
  if (config.testCrashPoint !== undefined) on.push(`NW_TEST_CRASH_POINT=${config.testCrashPoint}`);
  return on;
}

/**
 * Reads the agents' settings from environment variables. Empty values count as unset. With a
 * `claude-code:` model, `findClaude` checks for the `claude` binary (tests pass a fake lookup).
 */
export function readAgentsConfig(
  env: NodeJS.ProcessEnv,
  findClaude: (env: NodeJS.ProcessEnv) => ClaudeLookup = findClaudeBinary,
): AgentsConfig {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const parsed = envSchema.parse(present);
  const refused = DEMO_SETTINGS.filter((name) => parsed[name] !== undefined && parsed[name] !== 0);
  if (parsed.NODE_ENV === "production" && refused.length > 0)
    throw new Error(
      `${refused.join(", ")}: demo/test settings must not be set when NODE_ENV=production`,
    );
  // Same rule as the demo shop: a short or placeholder token is treated as missing.
  const tokenProblem = internalTokenProblem(parsed.NW_INTERNAL_TOKEN);
  const setup = modelSetup(parsed.NW_MODEL, present, findClaude);
  return {
    dbPath: parsed.NW_DB_PATH,
    logDir: parsed.NW_LOG_DIR,
    internalUrl: parsed.DEMO_SHOP_INTERNAL_URL,
    internalToken: tokenProblem === undefined ? parsed.NW_INTERNAL_TOKEN?.trim() : undefined,
    internalTokenProblem: tokenProblem,
    model: parsed.NW_MODEL,
    modelBackend: setup.backend,
    claudeBin: setup.claudeBin,
    modelDisabledReason: setup.reason,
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
    trapRetentionHours: parsed.NW_TRAP_RETENTION_HOURS,
    drainGraceMs: parsed.NW_DRAIN_GRACE_MS,
    testCrashPoint: parsed.NW_TEST_CRASH_POINT,
    sshLogDir: parsed.NW_SSH_TRAP_LOG_DIR,
    sshTrapUrl: parsed.NW_SSH_TRAP_INTERNAL_URL,
    sshAllowlist: AddressRanges.sshAllowlist(env),
  };
}
