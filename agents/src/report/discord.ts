import { DeliveryInterrupted, type DeliveryChannel, type RenderedReport } from "./channel.js";
import { escapeDiscord, maskAddresses, redactUrl, safeHeadline } from "./privacy.js";
import { PR_URL } from "./views.js";
import { discordWebhookProblem } from "./webhook.js";

export const DISCORD_LIMIT = 2000;

/**
 * A short Discord message: headline, top mistakes and needs, and where the full report is. The
 * report's own text is escaped, so underscores in names stay underscores.
 */
export function discordMessage(report: RenderedReport, limit = DISCORD_LIMIT): string {
  const s = report.summary;
  const lines = [
    `**Night Watch, night ${s.night_id} (times in ${s.time_zone}).** ${escapeDiscord(safeHeadline(report.headline))}`,
  ];
  if (report.resend === true)
    lines.push("_Sent again: an earlier send was interrupted, so this may be a duplicate._");
  const wrong = s.mistakes.items.slice(0, 3).map((m) => `- ${escapeDiscord(m.text)}`);
  lines.push(
    s.mistakes.items.length === 0
      ? "**What went wrong:** nothing I can find."
      : `**What went wrong (${String(s.mistakes.items.length)}):**\n${wrong.join("\n")}`,
  );
  if (s.needs_you.length > 0)
    lines.push(
      `**Needs you (${String(s.needs_you.length)}):**\n${s.needs_you
        .slice(0, 3)
        .map(
          (n) =>
            `- ${escapeDiscord(n.text)}${n.link !== null && PR_URL.test(n.link) ? ` <${n.link}>` : ""}`,
        )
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
  /** The longest Retry-After (429) worth waiting for; a longer one fails the send for now. */
  readonly maxRetryAfterMs?: number;
}

/** Milliseconds a 429 asks us to wait (`Retry-After` in seconds), or undefined. */
export function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (raw === null) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
}

/** Waits `ms`; resolves false at once if `signal` aborts. */
export function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve(false);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Posts a short message to a Discord webhook (discord.com or discordapp.com, `/api/webhooks/`
 * only), with a timeout, retries that honour Retry-After, no redirects, and a clean stop on
 * shutdown. Never logs the URL.
 */
export class DiscordChannel implements DeliveryChannel {
  readonly name = "discord";
  private readonly fetch: FetchLike;

  constructor(
    private readonly url: string,
    private readonly options: DiscordOptions = {},
  ) {
    const problem = discordWebhookProblem(url);
    if (problem !== undefined) throw new Error(`not a Discord webhook URL: ${problem}`);
    this.fetch = options.fetch ?? ((u, init) => fetch(u, init));
  }

  async send(report: RenderedReport, signal?: AbortSignal): Promise<string> {
    const body = JSON.stringify({
      content: discordMessage(report),
      allowed_mentions: { parse: [] },
    });
    const retries = this.options.retries ?? 2;
    const maxRetryAfter = this.options.maxRetryAfterMs ?? 10_000;
    let problem = "not sent";
    let wait = 0;
    const stopped = (): boolean => signal?.aborted === true;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0 && !(await pause(wait, signal))) throw new DeliveryInterrupted(false);
      if (stopped()) throw new DeliveryInterrupted(false);
      wait = (this.options.retryDelayMs ?? 1000) * 2 ** attempt;
      const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 10_000);
      try {
        const response = await this.fetch(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          redirect: "error",
          signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
        });
        if (response.ok)
          return `posted to ${redactUrl(this.url)} (HTTP ${String(response.status)})`;
        problem = `HTTP ${String(response.status)}`;
        if (response.status === 429) {
          const asked = retryAfterMs(response);
          if (asked !== undefined && asked > maxRetryAfter) {
            problem = `HTTP 429, asked to wait ${String(Math.ceil(asked / 1000))} s`;
            break;
          }
          wait = asked ?? wait;
        } else if (response.status < 500) break;
      } catch (error) {
        if (stopped()) throw new DeliveryInterrupted(true);
        problem = error instanceof Error ? error.name : "network error";
      }
    }
    throw new Error(`Discord webhook ${redactUrl(this.url)} failed: ${problem}`);
  }
}
