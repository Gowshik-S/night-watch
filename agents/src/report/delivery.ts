import { z } from "zod";
import { inTransaction, type Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";
import { maskAddresses, redactUrl, safeText } from "./privacy.js";
import type { NightSummary } from "./summary.js";

/** A written report, ready to deliver. */
export interface RenderedReport {
  readonly nightId: string;
  readonly headline: string;
  readonly markdown: string;
  readonly summary: NightSummary;
  /** Where the full report file is, for links in short messages. */
  readonly reportPath: string;
  readonly sha256: string;
}

/** One way of delivering the report. `send` throws when it fails; its result is a short detail. */
export interface DeliveryChannel {
  readonly name: string;
  send(report: RenderedReport): Promise<string>;
}

export type DeliveryStatus = "sent" | "already_sent" | "uncertain" | "failed";

export interface DeliveryOutcome {
  readonly channel: string;
  readonly status: DeliveryStatus;
  readonly detail: string;
}

const row = z.object({
  status: z.enum(["starting", "sent", "failed"]),
  attempts: z.number(),
  detail: z.string(),
});

function current(db: Db, nightId: string, channel: string) {
  const found = db
    .prepare(
      "SELECT status, attempts, detail FROM report_deliveries WHERE night_id = ? AND channel = ?",
    )
    .get(nightId, channel);
  return found === undefined ? undefined : row.parse(found);
}

function errorText(error: unknown): string {
  return safeText(error instanceof Error ? error.message : String(error), 200);
}

/**
 * Sends the report through `channel` at most once per night: "starting" is recorded before the
 * send and "sent" or "failed" after it (data-model rule 5). A night already sent is skipped; a
 * "starting" row left by a crash is not sent again either, because a webhook can't be asked whether
 * it arrived. A failed delivery is tried again on the next run.
 */
export async function deliverOnce(
  db: Db,
  channel: DeliveryChannel,
  report: RenderedReport,
  now: () => number,
): Promise<DeliveryOutcome> {
  const claim = inTransaction(db, () => {
    const existing = current(db, report.nightId, channel.name);
    if (existing?.status === "sent")
      return { skip: "already_sent" as const, detail: existing.detail };
    if (existing?.status === "starting")
      return {
        skip: "uncertain" as const,
        detail: "an earlier send was interrupted; not sent again",
      };
    const iso = new Date(now()).toISOString();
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
        data: { night_id: report.nightId, channel: channel.name },
      },
      now(),
    );
    return undefined;
  });
  if (claim !== undefined)
    return { channel: channel.name, status: claim.skip, detail: claim.detail };
  let status: "sent" | "failed";
  let detail: string;
  try {
    detail = safeText(await channel.send(report), 200);
    status = "sent";
  } catch (error) {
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

export const DISCORD_LIMIT = 2000;

/** A short Discord message: headline, top mistakes and needs, and where the full report is. */
export function discordMessage(report: RenderedReport, limit = DISCORD_LIMIT): string {
  const s = report.summary;
  const lines = [`**Night Watch, night ${s.night_id}.** ${report.headline}`];
  const wrong = s.mistakes.items.slice(0, 3).map((m) => `- ${m.text}`);
  lines.push(
    s.mistakes.items.length === 0
      ? "**What went wrong:** nothing I can find."
      : `**What went wrong (${String(s.mistakes.items.length)}):**\n${wrong.join("\n")}`,
  );
  if (s.needs_you.length > 0)
    lines.push(
      `**Needs you (${String(s.needs_you.length)}):**\n${s.needs_you
        .slice(0, 3)
        .map((n) => `- ${n.text}${n.link === null ? "" : ` <${n.link}>`}`)
        .join("\n")}`,
    );
  const link = `Full report: \`${report.reportPath}\``;
  let body = maskAddresses(lines.join("\n"));
  const room = limit - link.length - 2;
  if (body.length > room) body = `${body.slice(0, room - 1)}…`;
  return `${body}\n${link}`;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface DiscordOptions {
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
  /** Extra tries after the first, for network errors, 429 and 5xx answers. */
  readonly retries?: number;
  readonly retryDelayMs?: number;
}

/** Posts a short message to a Discord webhook, with a timeout and retries. Never logs the URL. */
export class DiscordChannel implements DeliveryChannel {
  readonly name = "discord";
  private readonly fetch: FetchLike;

  constructor(
    private readonly url: string,
    private readonly options: DiscordOptions = {},
  ) {
    this.fetch = options.fetch ?? ((u, init) => fetch(u, init));
  }

  async send(report: RenderedReport): Promise<string> {
    const body = JSON.stringify({
      content: discordMessage(report),
      allowed_mentions: { parse: [] },
    });
    const retries = this.options.retries ?? 2;
    let problem = "not sent";
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0)
        await new Promise((resolve) =>
          setTimeout(resolve, (this.options.retryDelayMs ?? 1000) * 2 ** (attempt - 1)),
        );
      try {
        const response = await this.fetch(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
        });
        if (response.ok)
          return `posted to ${redactUrl(this.url)} (HTTP ${String(response.status)})`;
        problem = `HTTP ${String(response.status)}`;
        if (response.status !== 429 && response.status < 500) break;
      } catch (error) {
        problem = error instanceof Error ? error.name : "network error";
      }
    }
    throw new Error(`Discord webhook ${redactUrl(this.url)} failed: ${problem}`);
  }
}

/** Placeholder for email delivery: no mail transport exists yet, so it always reports "not sent". */
export class EmailStubChannel implements DeliveryChannel {
  readonly name = "email";

  constructor(private readonly to: string) {}

  send(): Promise<string> {
    return Promise.reject(
      new Error(`email delivery is a stub: nothing was sent to ${this.to.replace(/^[^@]*/, "…")}`),
    );
  }
}
