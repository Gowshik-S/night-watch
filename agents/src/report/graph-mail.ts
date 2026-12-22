import { hostname } from "node:os";
import { z } from "zod";
import type { DeliveryChannel, RenderedReport } from "./channel.js";
import type { EmailConfig } from "./email-config.js";
import { emailHtml, emailSubject } from "./email-message.js";
import { AppOnlyTokens, DelegatedTokens, type AccessTokens } from "./graph-auth.js";
import { postWithRetry, type HttpAnswer, type HttpOptions } from "./graph-http.js";
import { repositoryRoot } from "./graph-token-file.js";
import { maskEmail } from "./privacy.js";

export const GRAPH_HOST = "https://graph.microsoft.com/v1.0";

export interface GraphMailOptions extends HttpOptions {
  readonly now?: () => number;
  /** The machine named in the footer (default: this host's name). */
  readonly server?: string;
  /** The delegated token file must stay outside it (default: this checkout). */
  readonly repoRoot?: string | undefined;
  /** Where access tokens come from (default: from the mode's settings). */
  readonly tokens?: AccessTokens;
}

/** Only a Graph error's code (`ErrorAccessDenied`): its message could quote the request. */
const graphError = z.object({
  error: z.object({ code: z.string().regex(/^[A-Za-z0-9_.]{1,64}$/) }),
});

function graphCode(answer: HttpAnswer): string {
  const parsed = graphError.safeParse(answer.json);
  return parsed.success ? ` ${parsed.data.error.code}` : "";
}

/** The sendMail request body: an HTML message to every recipient, kept in Sent Items. */
export function sendMailBody(report: RenderedReport, to: readonly string[], html: string) {
  return {
    message: {
      subject: emailSubject(report),
      body: { contentType: "HTML", content: html },
      toRecipients: to.map((address) => ({ emailAddress: { address } })),
    },
    saveToSentItems: true,
  };
}

function tokensFor(config: EmailConfig, options: GraphMailOptions): AccessTokens {
  const now = options.now ?? Date.now;
  if (config.mode === "delegated")
    return new DelegatedTokens(
      {
        tenantId: config.tenantId ?? "consumers",
        clientId: config.clientId ?? "",
        tokenFile: config.tokenFile,
        repoRoot: "repoRoot" in options ? options.repoRoot : repositoryRoot(),
      },
      options,
      now,
    );
  return new AppOnlyTokens(
    {
      tenantId: config.tenantId ?? "",
      clientId: config.clientId ?? "",
      clientSecret: config.clientSecret ?? "",
    },
    options,
    now,
  );
}

/**
 * Emails the morning report through Microsoft Graph: app-only (`/users/{from}/sendMail`, client
 * credentials) or delegated (`/me/sendMail`, the refresh token `npm run graph-login` saved). Both
 * calls have a time limit and one retry on 429 or 5xx that honours Retry-After. Errors carry only
 * status and error codes, never the secret, a token or a response body.
 */
export class GraphMailChannel implements DeliveryChannel {
  readonly name = "email";
  private readonly tokens: AccessTokens;
  private readonly now: () => number;

  constructor(
    private readonly config: EmailConfig,
    private readonly options: GraphMailOptions = {},
  ) {
    if (config.missing.length > 0)
      throw new Error(`email is not configured: set ${config.missing.join(", ")}`);
    this.tokens = options.tokens ?? tokensFor(config, options);
    this.now = options.now ?? Date.now;
  }

  /** Where sendMail is posted: the sending mailbox (app-only) or the signed-in person. */
  get sendUrl(): string {
    return this.config.mode === "delegated"
      ? `${GRAPH_HOST}/me/sendMail`
      : `${GRAPH_HOST}/users/${encodeURIComponent(this.config.from ?? "")}/sendMail`;
  }

  private refused(answer: HttpAnswer): string {
    const what = `Graph refused the send (HTTP ${String(answer.status)}${graphCode(answer)})`;
    if (this.config.mode === "delegated")
      return `${what}: check the Mail.Send delegated permission and sign in again with npm run graph-login`;
    return `${what}: check the Mail.Send application permission, its admin consent, any application access policy, and that the mailbox ${maskEmail(this.config.from ?? "")} exists`;
  }

  async send(report: RenderedReport, signal?: AbortSignal): Promise<string> {
    const token = await this.tokens.token(signal);
    const html = emailHtml(report, {
      server: this.options.server ?? hostname(),
      atMs: this.now(),
    });
    const answer = await postWithRetry(
      {
        label: "Graph sendMail",
        url: this.sendUrl,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(sendMailBody(report, this.config.to, html)),
        delivers: true,
        retryNetworkErrors: false,
      },
      this.options,
      signal,
    );
    if (answer.status === 401 || answer.status === 403) {
      this.tokens.forget();
      throw new Error(this.refused(answer));
    }
    if (!answer.ok)
      throw new Error(`Graph sendMail failed: HTTP ${String(answer.status)}${graphCode(answer)}`);
    const warning = this.tokens.warning;
    return `emailed to ${this.config.to.map(maskEmail).join(", ")}${warning === undefined ? "" : `; ${warning}`}`;
  }
}
