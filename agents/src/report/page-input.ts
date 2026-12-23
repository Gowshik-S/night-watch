/** What the report page reads: the parts of `summary.json` it shows, and a person's `notes.json`. */
import { clockMinutes, isNightId, isTimeZone } from "@night-watch/shared";
import { z } from "zod";
import { MISTAKE_KINDS, type Mistake } from "./mistakes.js";
import type { NightSummary, TimelineEntry } from "./summary.js";

export type PageIncident = Pick<
  TimelineEntry,
  "incident_id" | "time" | "subject" | "verdict" | "attack_type" | "action"
>;

/** The parts of a `NightSummary` the page shows, so any summary the Reporter builds fits. */
export interface PageSummary extends Pick<
  NightSummary,
  "night_id" | "time_zone" | "generated_at" | "totals" | "needs_you" | "crash_resume" | "fixes"
> {
  readonly window: Pick<NightSummary["window"], "local_start" | "local_end">;
  readonly headline_facts: Pick<NightSummary["headline_facts"], "rushes_let_through">;
  readonly timeline: readonly PageIncident[];
  readonly mistakes: {
    readonly basis: NightSummary["mistakes"]["basis"];
    readonly items: readonly (Pick<Mistake, "kind" | "incident_id" | "text"> & {
      readonly count?: number | undefined;
    })[];
  };
  readonly costs: Pick<
    NightSummary["costs"],
    "model_calls" | "rule_based_answers" | "tirion_runs" | "tirion_cost_usd"
  >;
  readonly trap: Pick<NightSummary["trap"], "trapped_visitors" | "logged_tries" | "previews">;
  /** Missing in summaries written before the SSH watch existed. */
  readonly ssh?: NightSummary["ssh"] | undefined;
}

const whole = z.int().nonnegative();
const incidentId = z.int().nullable();
const tally = z.record(z.string(), whole);
const strings = z.array(z.string());

/** `YYYY-MM-DD HH:MM` as a UTC instant, only to check it and to format its date. */
export function wallTime(local: string): number {
  return Date.parse(`${local.replace(" ", "T")}:00Z`);
}

const localTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  .refine((v) => !Number.isNaN(wallTime(v)), "not a real date and time");

export const pageSummarySchema: z.ZodType<PageSummary> = z.object({
  night_id: z.string().refine(isNightId, "not a night id (YYYY-MM-DD)"),
  window: z.object({ local_start: localTime, local_end: localTime }),
  time_zone: z.string().refine(isTimeZone, "not a known time zone"),
  generated_at: z.iso.datetime(),
  headline_facts: z.object({ rushes_let_through: whole }),
  totals: z.object({
    incidents: whole,
    decisions: whole,
    by_verdict: tally,
    by_action: tally,
    limits_applied: whole,
    actions_failed: whole,
  }),
  timeline: z.array(
    z.object({
      incident_id: z.int(),
      time: z.string().refine((v) => clockMinutes(v) !== undefined, "not an HH:MM time"),
      subject: z.string(),
      verdict: z.string(),
      attack_type: z.string().nullable(),
      action: z.string(),
    }),
  ),
  mistakes: z.object({
    basis: z.enum(["truth", "self"]),
    items: z.array(
      z.object({
        kind: z.enum(MISTAKE_KINDS),
        incident_id: incidentId,
        text: z.string(),
        count: whole.optional(),
      }),
    ),
  }),
  needs_you: z.array(
    z.object({
      kind: z.enum(["pull_request", "unclear", "escalated", "fix_failed", "key_change"]),
      incident_id: incidentId,
      text: z.string(),
      link: z.string().nullable(),
    }),
  ),
  crash_resume: z.array(z.object({ time: z.string(), text: z.string() })),
  costs: z.object({
    model_calls: whole,
    rule_based_answers: whole,
    tirion_runs: whole,
    tirion_cost_usd: z.number().nonnegative().nullable(),
  }),
  fixes: z.array(
    z.object({ incident_id: z.int(), status: z.string(), pull_request: z.string().nullable() }),
  ),
  trap: z.object({ trapped_visitors: whole, logged_tries: whole, previews: strings }),
  ssh: z
    .object({
      attempts: whole,
      failed_logins: whole,
      intrusions: whole,
      intruders: whole,
      blocked_addresses: whole,
      lockdowns: whole,
      top_usernames: strings,
      intruder_commands: strings,
      top_addresses: strings,
    })
    .optional(),
});

/** What a person adds after the night. Strict, so a misspelled field is never silently dropped. */
export const pageNotesSchema = z.strictObject({
  watched: z.string(),
  drills: z.string(),
  corrections: z.array(z.string()),
});
export type PageNotes = z.infer<typeof pageNotesSchema>;
