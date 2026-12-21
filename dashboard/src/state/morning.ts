/**
 * The Reporter's own night summary: the `summary.json` it writes beside morning-report.md
 * (`NightSummary` in agents/src/report/summary.ts). The dashboard shows these numbers instead of
 * recounting them, so the screen and the report never disagree. Only the parts the screen shows are
 * kept (unknown fields, like the timeline, are dropped); anything malformed is refused.
 */
import { z } from "zod";

const count = z.int().nonnegative();
const amount = z.number().nonnegative();

export const morningSummarySchema = z.object({
  night_id: z.string(),
  window: z.object({ start: z.string(), end: z.string() }),
  generated_at: z.string(),
  headline_facts: z.object({
    attacks_stopped: count,
    rushes_let_through: count,
    needs_you: count,
    mistakes: count,
  }),
  totals: z.object({
    incidents: count,
    decisions: count,
    by_verdict: z.record(z.string(), count),
    by_action: z.record(z.string(), count),
    limits_applied: count,
    actions_failed: count,
  }),
  mistakes: z.object({
    basis: z.enum(["truth", "self"]),
    items: z.array(
      z.object({ kind: z.string(), incident_id: z.int().nullable(), text: z.string() }),
    ),
  }),
  cost_saved: z.object({
    blocked_requests: count,
    trapped_requests: count,
    compute_seconds: amount,
    megabytes: amount,
    method: z.string(),
  }),
  needs_you: z.array(
    z.object({
      kind: z.string(),
      incident_id: z.int().nullable(),
      text: z.string(),
      link: z.string().nullable(),
    }),
  ),
  crash_resume: z.array(z.object({ time: z.string(), text: z.string() })),
  costs: z.object({
    model_calls: count,
    rule_based_answers: count,
    tirion_runs: count,
    tirion_cost_usd: amount.nullable(),
  }),
  fixes: z.array(
    z.object({ incident_id: z.int(), status: z.string(), pull_request: z.string().nullable() }),
  ),
  decoy_keys: z.object({ total: count, retired: count, active: count }),
  trap: z.object({ trapped_visitors: count, trap_events: count, logged_tries: count }),
  truth: z.object({ available: z.boolean(), waves: count }),
  /** The SSH watch; missing in summaries written before it existed. */
  ssh: z
    .object({
      attempts: count,
      failed_logins: count,
      intrusions: count,
      intruders: count,
      blocked_addresses: count,
      lockdowns: count,
      top_usernames: z.array(z.string().max(64)).max(20),
      intruder_commands: z.array(z.string().max(200)).max(20),
      top_addresses: z.array(z.string().max(64)).max(20),
    })
    .optional(),
});

export type MorningSummary = z.infer<typeof morningSummarySchema>;

/** The summary from unknown JSON, or null when it is not the Reporter's shape. */
export function parseMorningSummary(value: unknown): MorningSummary | null {
  const parsed = morningSummarySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
