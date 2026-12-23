import { z } from "zod";
import { formRequest, postWithRetry, type HttpAnswer, type HttpOptions } from "./graph-http.js";
import { readTokenFile, writeTokenFile } from "./graph-token-file.js";

export const LOGIN_HOST = "https://login.microsoftonline.com";
/** App-only: every application permission the app was granted (Mail.Send). */
export const APP_SCOPE = "https://graph.microsoft.com/.default";
/** Delegated: send as the signed-in person, and keep signing in without them. */
export const DELEGATED_SCOPE = "offline_access Mail.Send";

export function tokenUrl(tenant: string): string {
  return `${LOGIN_HOST}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
}

export const tokenAnswer = z.object({
  access_token: z.string().min(1),
  expires_in: z.coerce.number().positive(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
});
export type TokenAnswer = z.infer<typeof tokenAnswer>;

/** Only the parts of an OAuth error that can't echo a secret: its code and AADSTS numbers. */
const oauthError = z.object({
  error: z.string().regex(/^[a-z_]{1,64}$/),
  error_codes: z.array(z.number().int().nonnegative()).max(5).optional(),
});

/** The OAuth error code of an answer (`authorization_pending`, `invalid_grant`), if any. */
export function oauthErrorCode(answer: HttpAnswer): string | undefined {
  const parsed = oauthError.safeParse(answer.json);
  return parsed.success ? parsed.data.error : undefined;
}

const HINTS: Readonly<Record<string, string>> = {
  invalid_client:
    "check NW_GRAPH_CLIENT_ID and NW_GRAPH_CLIENT_SECRET (a client secret expires; make a new one)",
  unauthorized_client:
    'check the app registration (for delegated sign-in, turn on "Allow public client flows")',
  invalid_grant: "the saved sign-in expired or was revoked: run npm run graph-login again",
  invalid_scope: "check the app's Mail.Send permission",
  invalid_request: "check NW_GRAPH_TENANT_ID and NW_GRAPH_CLIENT_ID",
};

/** Why a token request failed, from status, error code and AADSTS numbers only. */
export function tokenFailure(answer: HttpAnswer): string {
  const parsed = oauthError.safeParse(answer.json);
  if (!parsed.success) return `Microsoft sign-in failed: HTTP ${String(answer.status)}`;
  const codes = (parsed.data.error_codes ?? []).map((c) => `AADSTS${String(c)}`).join(", ");
  const hint = HINTS[parsed.data.error];
  return `Microsoft sign-in failed: HTTP ${String(answer.status)} ${parsed.data.error}${codes === "" ? "" : ` (${codes})`}${hint === undefined ? "" : `; ${hint}`}`;
}

/** Posts a token request (safe to repeat, so network errors are retried too). */
export function postTokenRequest(
  tenant: string,
  fields: Readonly<Record<string, string>>,
  http: HttpOptions,
  signal: AbortSignal | undefined,
): Promise<HttpAnswer> {
  return postWithRetry(
    {
      label: "Microsoft sign-in",
      url: tokenUrl(tenant),
      ...formRequest(fields),
      delivers: false,
      retryNetworkErrors: true,
    },
    http,
    signal,
  );
}

/** A token answer, or a clear error when the answer has none. */
export function parseTokenAnswer(answer: HttpAnswer): TokenAnswer {
  if (!answer.ok) throw new Error(tokenFailure(answer));
  const parsed = tokenAnswer.safeParse(answer.json);
  if (!parsed.success) throw new Error("Microsoft sign-in answered without an access token");
  return parsed.data;
}

/** Where access tokens for sendMail come from. */
export interface AccessTokens {
  token(signal?: AbortSignal): Promise<string>;
  /** Drops the cached token (after Graph refused it). */
  forget(): void;
  /** A problem worth reporting with a successful send (a rotated token that couldn't be saved). */
  readonly warning: string | undefined;
}

/** Tokens are reused until this long before they expire (or half their life, if shorter). */
export const EXPIRY_MARGIN_MS = 5 * 60_000;

abstract class CachedTokens implements AccessTokens {
  private cached: { value: string; refreshAtMs: number } | undefined;
  warning: string | undefined;

  constructor(
    protected readonly http: HttpOptions,
    private readonly now: () => number,
  ) {}

  protected abstract fetchToken(signal: AbortSignal | undefined): Promise<TokenAnswer>;

  async token(signal?: AbortSignal): Promise<string> {
    if (this.cached !== undefined && this.now() < this.cached.refreshAtMs) return this.cached.value;
    const started = this.now();
    const answer = await this.fetchToken(signal);
    const lifeMs = answer.expires_in * 1000;
    this.cached = {
      value: answer.access_token,
      refreshAtMs: started + lifeMs - Math.min(EXPIRY_MARGIN_MS, lifeMs / 2),
    };
    return answer.access_token;
  }

  forget(): void {
    this.cached = undefined;
  }
}

export interface AppOnlySettings {
  readonly tenantId: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** App-only sign-in (client credentials) for a work or school tenant. */
export class AppOnlyTokens extends CachedTokens {
  constructor(
    private readonly settings: AppOnlySettings,
    http: HttpOptions = {},
    now: () => number = Date.now,
  ) {
    super(http, now);
  }

  protected async fetchToken(signal: AbortSignal | undefined): Promise<TokenAnswer> {
    const answer = await postTokenRequest(
      this.settings.tenantId,
      {
        client_id: this.settings.clientId,
        client_secret: this.settings.clientSecret,
        scope: APP_SCOPE,
        grant_type: "client_credentials",
      },
      this.http,
      signal,
    );
    return parseTokenAnswer(answer);
  }
}

export interface DelegatedSettings {
  readonly tenantId: string;
  readonly clientId: string;
  readonly tokenFile: string;
  /** The token file must stay outside it. */
  readonly repoRoot: string | undefined;
}

/**
 * Delegated sign-in: refreshes an access token from the refresh token `npm run graph-login` saved,
 * and saves the rotated refresh token Microsoft sends back (atomically, 0600).
 */
export class DelegatedTokens extends CachedTokens {
  constructor(
    private readonly settings: DelegatedSettings,
    http: HttpOptions = {},
    private readonly clock: () => number = Date.now,
  ) {
    super(http, clock);
  }

  protected async fetchToken(signal: AbortSignal | undefined): Promise<TokenAnswer> {
    const saved = readTokenFile(this.settings.tokenFile);
    if (saved.client_id !== this.settings.clientId || saved.tenant !== this.settings.tenantId)
      throw new Error(
        `${this.settings.tokenFile} was saved for another app or tenant: run npm run graph-login again`,
      );
    const answer = parseTokenAnswer(
      await postTokenRequest(
        this.settings.tenantId,
        {
          client_id: this.settings.clientId,
          grant_type: "refresh_token",
          refresh_token: saved.refresh_token,
          scope: DELEGATED_SCOPE,
        },
        this.http,
        signal,
      ),
    );
    this.warning = undefined;
    if (answer.refresh_token !== undefined && answer.refresh_token !== saved.refresh_token) {
      try {
        writeTokenFile(
          this.settings.tokenFile,
          {
            ...saved,
            refresh_token: answer.refresh_token,
            scope: answer.scope ?? saved.scope,
            saved_at: new Date(this.clock()).toISOString(),
          },
          this.settings.repoRoot,
        );
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "an error";
        this.warning = `could not save the renewed sign-in to ${this.settings.tokenFile} (${code})`;
      }
    }
    return answer;
  }
}
