import { z } from "zod";
import { inTransaction, type Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";
import { DeliveryInterrupted, type DeliveryChannel, type RenderedReport } from "./channel.js";
import { maskEmail, safeText } from "./privacy.js";

export { DeliveryInterrupted, type DeliveryChannel, type RenderedReport } from "./channel.js";
export { DISCORD_LIMIT, DiscordChannel, discordMessage, type DiscordOptions } from "./discord.js";
export { GraphMailChannel, type GraphMailOptions } from "./graph-mail.js";

export type DeliveryStatus = "sent" | "already_sent" | "uncertain" | "failed" | "skipped";

export interface DeliveryOutcome {
  readonly channel: string;
  readonly status: DeliveryStatus;
  readonly detail: string;
}

const row = z.object({
  status: z.enum(["starting", "sent", "failed"]),
  attempts: z.number(),
  detail: z.string(),
  updated_at: z.string(),
});
export type DeliveryRow = z.infer<typeof row>;

/** The night's delivery row for `channel`, if any. */
export function deliveryRow(db: Db, nightId: string, channel: string): DeliveryRow | undefined {
  const found = db
    .prepare(
      "SELECT status, attempts, detail, updated_at FROM report_deliveries WHERE night_id = ? AND channel = ?",
    )
    .get(nightId, channel);
  return found === undefined ? undefined : row.parse(found);
}

/** A send left "starting" this long ago (a crash or a stop mid-send) is sent again, marked as such. */
export const UNCERTAIN_RETRY_MS = 15 * 60_000;
/** The watcher tries a failed delivery again after this long. */
export const FAILED_RETRY_MS = 5 * 60_000;
/** The watcher stops after this many attempts per night and channel (`npm run report` doesn't). */
export const MAX_ATTEMPTS = 5;

function ageMs(r: DeliveryRow, nowMs: number): number {
  const at = Date.parse(r.updated_at);
  return Number.isNaN(at) ? 0 : nowMs - at;
}

/** Whether the watcher should (re)deliver the night through `channel` now. Pure apart from the read. */
export function needsDelivery(
  db: Db,
  nightId: string,
  channel: DeliveryChannel,
  nowMs: number,
): boolean {
  if (channel.unavailable !== undefined) return false;
  const r = deliveryRow(db, nightId, channel.name);
  if (r === undefined) return true;
  if (r.status === "sent" || r.attempts >= MAX_ATTEMPTS) return false;
  return ageMs(r, nowMs) >= (r.status === "failed" ? FAILED_RETRY_MS : UNCERTAIN_RETRY_MS);
}

function errorText(error: unknown): string {
  return safeText(error instanceof Error ? error.message : String(error), 200);
}

export interface DeliverOptions {
  /** Shutdown: the channel stops cleanly (see `DeliveryInterrupted`). */
  readonly signal?: AbortSignal | undefined;
  /** `npm run report -- --resend`: send even when the night was already sent (or is uncertain). */
  readonly force?: boolean | undefined;
}

type Claim =
  { readonly skip: DeliveryStatus; readonly detail: string } | { readonly resend: boolean };

function claim(
  db: Db,
  channel: DeliveryChannel,
  report: RenderedReport,
  nowMs: number,
  force: boolean,
): Claim {
  return inTransaction(db, () => {
    const existing = deliveryRow(db, report.nightId, channel.name);
    if (existing?.status === "sent" && !force)
      return { skip: "already_sent", detail: existing.detail };
    const resend = existing?.status === "starting";
    if (resend && !force && ageMs(existing, nowMs) < UNCERTAIN_RETRY_MS)
      return {
        skip: "uncertain",
        detail: `an earlier send was interrupted; delivery uncertain, sent again (marked as a possible duplicate) after ${String(UNCERTAIN_RETRY_MS / 60_000)} min`,
      };
    const iso = new Date(nowMs).toISOString();
    db.prepare(
      `INSERT INTO report_deliveries (night_id, channel, status, detail, report_sha256, attempts, created_at, updated_at)
       VALUES (?, ?, 'starting', '', ?, 1, ?, ?)
       ON CONFLICT (night_id, channel) DO UPDATE SET status = 'starting', report_sha256 = excluded.report_sha256,
         attempts = attempts + 1, updated_at = excluded.updated_at`,
    ).run(report.nightId, channel.name, report.sha256, iso, iso);
    appendEvent(
      db,
      {
        type: "report_delivery_starting",
        data: { night_id: report.nightId, channel: channel.name, resend, forced: force },
      },
      nowMs,
    );
    return { resend };
  });
}

/**
 * Sends the report through `channel` at most once per night: "starting" is recorded before the
 * send and "sent" or "failed" after it (data-model rule 5). A night already sent is skipped. A
 * "starting" row left by a crash means delivery is uncertain (a webhook can't be asked whether it
 * arrived): it is reported as such, and sent again after `UNCERTAIN_RETRY_MS` with a note that it
 * may be a duplicate. A failed delivery is tried again on the next run; a channel that can't send
 * at all is skipped without a row. `force` sends again whatever the row says.
 */
export async function deliverOnce(
  db: Db,
  channel: DeliveryChannel,
  report: RenderedReport,
  now: () => number,
  options: DeliverOptions = {},
): Promise<DeliveryOutcome> {
  if (channel.unavailable !== undefined)
    return { channel: channel.name, status: "skipped", detail: channel.unavailable };
  const claimed = claim(db, channel, report, now(), options.force === true);
  if ("skip" in claimed)
    return { channel: channel.name, status: claimed.skip, detail: claimed.detail };
  let status: "sent" | "failed";
  let detail: string;
  try {
    detail = safeText(
      await channel.send({ ...report, resend: claimed.resend }, options.signal),
      200,
    );
    status = "sent";
  } catch (error) {
    // Stopped mid-request: it may have arrived, so the row stays "starting" (uncertain).
    if (error instanceof DeliveryInterrupted && error.inFlight)
      return {
        channel: channel.name,
        status: "uncertain",
        detail: "stopped in the middle of a send; delivery uncertain",
      };
    detail = errorText(error);
    status = "failed";
  }
  inTransaction(db, () => {
    db.prepare(
      "UPDATE report_deliveries SET status = ?, detail = ?, updated_at = ? WHERE night_id = ? AND channel = ?",
    ).run(status, detail, new Date(now()).toISOString(), report.nightId, channel.name);
    // One kind for both outcomes, as the dashboard reads it: `ok: false` turns the Reporter red.
    appendEvent(
      db,
      {
        type: "report_delivered",
        data: { night_id: report.nightId, channel: channel.name, ok: status === "sent", detail },
      },
      now(),
    );
  });
  return { channel: channel.name, status, detail };
}

/**
 * Email without Microsoft Graph settings: the channel reports itself unavailable, so setting only
 * `NW_REPORT_EMAIL_TO` gives a "skipped" outcome naming what is missing, never a failed run.
 */
export class EmailNotConfiguredChannel implements DeliveryChannel {
  readonly name = "email";
  readonly unavailable: string;

  constructor(to: readonly string[], missing: readonly string[]) {
    this.unavailable = `email delivery is not configured (set ${missing.join(", ")}): skipped, nothing was sent to ${to.map(maskEmail).join(", ")}`;
  }

  send(): Promise<string> {
    return Promise.reject(new Error(this.unavailable));
  }
}
