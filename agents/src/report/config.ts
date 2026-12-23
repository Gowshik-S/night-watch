import { readNightRules, type NightRules } from "@night-watch/shared";
import { z } from "zod";
import { readEmailConfig, type EmailConfig } from "./email-config.js";
import { DEFAULT_MAX_WAVE_MS } from "./truth.js";
import { discordWebhookProblem } from "./webhook.js";

const intFrom = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const schema = z.object({
  NW_RUNS_DIR: z.string().min(1).default("runs"),
  NW_TRUTH_DIR: z.string().min(1).optional(),
  NW_REPORT_WEBHOOK_URL: z
    .string()
    .refine((url) => discordWebhookProblem(url) === undefined, {
      message: "must be a Discord webhook: https://discord.com/api/webhooks/...",
    })
    .optional(),
  NW_REPORT_MODEL_CALLS: intFrom(2, 0, 10),
  NW_NIGHT_END: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be HH:MM (local time in NW_TIMEZONE), e.g. 06:00")
    .optional(),
  NW_REPORT_QUIET_MS: intFrom(10 * 60_000, 0, 24 * 60 * 60_000),
  NW_REPORT_CHECK_MS: intFrom(60_000, 1_000, 60 * 60_000),
  NW_REPORT_MAX_WAVE_MS: intFrom(DEFAULT_MAX_WAVE_MS, 60_000, 24 * 60 * 60_000),
});

export interface ReportConfig {
  readonly runsDir: string;
  /** Folder of the traffic truth file, for scoring; undefined means score from own records. */
  readonly truthDir: string | undefined;
  /** Discord webhook (a secret: never logged or written to a report). */
  readonly webhookUrl: string | undefined;
  /** Email through Microsoft Graph (`NW_REPORT_EMAIL_TO` and `NW_GRAPH_*`), or undefined. */
  readonly email: EmailConfig | undefined;
  readonly maxModelCalls: number;
  /** Time zone and cutoff of a night (`NW_TIMEZONE`, `NW_NIGHT_CUTOFF`). */
  readonly night: NightRules;
  /** `HH:MM` local end of the night (in `night.timeZone`), or undefined. */
  readonly nightEnd: string | undefined;
  /** Quiet time after the truth file's last wave before the night counts as over. */
  readonly quietMs: number;
  /** How often the agents check whether the night is over. */
  readonly checkMs: number;
  /** A wave with no `ended` line counts as ended this long after it started. */
  readonly maxWaveMs: number;
}

/** Reads the morning report's settings from environment variables. Empty values count as unset. */
export function readReportConfig(env: NodeJS.ProcessEnv): ReportConfig {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const parsed = schema.parse(present);
  const night = readNightRules(env);
  if (parsed.NW_NIGHT_END === night.cutoff)
    throw new Error(
      `NW_NIGHT_END (${parsed.NW_NIGHT_END}) must differ from NW_NIGHT_CUTOFF (${night.cutoff}): the night would end the moment it starts`,
    );
  return {
    runsDir: parsed.NW_RUNS_DIR,
    truthDir: parsed.NW_TRUTH_DIR,
    webhookUrl: parsed.NW_REPORT_WEBHOOK_URL,
    email: readEmailConfig(present),
    maxModelCalls: parsed.NW_REPORT_MODEL_CALLS,
    night,
    nightEnd: parsed.NW_NIGHT_END,
    quietMs: parsed.NW_REPORT_QUIET_MS,
    checkMs: parsed.NW_REPORT_CHECK_MS,
    maxWaveMs: parsed.NW_REPORT_MAX_WAVE_MS,
  };
}
