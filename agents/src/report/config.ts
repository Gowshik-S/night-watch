import { z } from "zod";

const intFrom = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const schema = z.object({
  NW_RUNS_DIR: z.string().min(1).default("runs"),
  NW_TRUTH_DIR: z.string().min(1).optional(),
  NW_REPORT_WEBHOOK_URL: z.url({ protocol: /^https$/ }).optional(),
  NW_REPORT_EMAIL_TO: z.email().optional(),
  NW_REPORT_MODEL_CALLS: intFrom(2, 0, 10),
  NW_NIGHT_END: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be HH:MM (UTC), e.g. 06:00")
    .optional(),
  NW_REPORT_QUIET_MS: intFrom(10 * 60_000, 0, 24 * 60 * 60_000),
  NW_REPORT_CHECK_MS: intFrom(60_000, 1_000, 60 * 60_000),
});

export interface ReportConfig {
  readonly runsDir: string;
  /** Folder of the traffic truth file, for scoring; undefined means score from own records. */
  readonly truthDir: string | undefined;
  /** Discord webhook (a secret: never logged or written to a report). */
  readonly webhookUrl: string | undefined;
  readonly emailTo: string | undefined;
  readonly maxModelCalls: number;
  /** `HH:MM` UTC end of the night, or undefined. */
  readonly nightEnd: string | undefined;
  /** Quiet time after the truth file's last wave before the night counts as over. */
  readonly quietMs: number;
  /** How often the agents check whether the night is over. */
  readonly checkMs: number;
}

/** Reads the morning report's settings from environment variables. Empty values count as unset. */
export function readReportConfig(env: NodeJS.ProcessEnv): ReportConfig {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const parsed = schema.parse(present);
  return {
    runsDir: parsed.NW_RUNS_DIR,
    truthDir: parsed.NW_TRUTH_DIR,
    webhookUrl: parsed.NW_REPORT_WEBHOOK_URL,
    emailTo: parsed.NW_REPORT_EMAIL_TO,
    maxModelCalls: parsed.NW_REPORT_MODEL_CALLS,
    nightEnd: parsed.NW_NIGHT_END,
    quietMs: parsed.NW_REPORT_QUIET_MS,
    checkMs: parsed.NW_REPORT_CHECK_MS,
  };
}
