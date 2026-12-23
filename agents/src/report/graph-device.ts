import { z } from "zod";
import { pause } from "./discord.js";
import {
  DELEGATED_SCOPE,
  LOGIN_HOST,
  oauthErrorCode,
  parseTokenAnswer,
  postTokenRequest,
  tokenFailure,
} from "./graph-auth.js";
import { formRequest, postWithRetry, type HttpOptions } from "./graph-http.js";
import { tokenFileProblem, writeTokenFile } from "./graph-token-file.js";

export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const deviceCodeAnswer = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1).max(64),
  verification_uri: z.url(),
  expires_in: z.coerce.number().positive(),
  interval: z.coerce.number().positive().max(60).default(5),
  message: z.string().max(1000).optional(),
});

/** `text` on one line with no control characters (Microsoft's message, before printing it). */
export function printable(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 ? " " : ch;
  }
  return out.trim();
}

export interface DeviceLoginOptions {
  readonly tenantId: string;
  readonly clientId: string;
  readonly tokenFile: string;
  readonly repoRoot: string | undefined;
  readonly print: (line: string) => void;
  readonly http?: HttpOptions;
  readonly now?: () => number;
  /** Waits between polls; resolves false when stopped (tests make it instant). */
  readonly sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<boolean>;
  readonly signal?: AbortSignal;
}

/** How much longer `slow_down` asks each poll to wait (RFC 8628). */
export const SLOW_DOWN_MS = 5_000;

/**
 * The one-time delegated sign-in (device code flow): prints Microsoft's message (a URL and a code
 * to enter in a browser), polls until the person signs in, and saves the refresh token to
 * `tokenFile` (0600, outside the repository). Resolves to where it was saved; throws a clear
 * reason when the code expires, sign-in is declined or Microsoft refuses. Never prints a token.
 */
export async function deviceCodeLogin(options: DeviceLoginOptions): Promise<string> {
  const http = options.http ?? {};
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? pause;
  const problem = tokenFileProblem(options.tokenFile, options.repoRoot);
  if (problem !== undefined) throw new Error(problem);
  const started = await postWithRetry(
    {
      label: "Microsoft sign-in",
      url: `${LOGIN_HOST}/${encodeURIComponent(options.tenantId)}/oauth2/v2.0/devicecode`,
      ...formRequest({ client_id: options.clientId, scope: DELEGATED_SCOPE }),
      delivers: false,
      retryNetworkErrors: true,
    },
    http,
    options.signal,
  );
  if (!started.ok) throw new Error(tokenFailure(started));
  const parsed = deviceCodeAnswer.safeParse(started.json);
  if (!parsed.success) throw new Error("Microsoft sign-in answered without a device code");
  const code = parsed.data;
  options.print(
    printable(
      code.message ??
        `To sign in, use a web browser to open ${code.verification_uri} and enter the code ${code.user_code} to authenticate.`,
    ),
  );
  const deadline = now() + code.expires_in * 1000;
  let intervalMs = code.interval * 1000;
  for (;;) {
    if (!(await sleep(intervalMs, options.signal))) throw new Error("sign-in stopped");
    if (now() >= deadline)
      throw new Error("the code expired before sign-in finished: run npm run graph-login again");
    const answer = await postTokenRequest(
      options.tenantId,
      { client_id: options.clientId, grant_type: DEVICE_CODE_GRANT, device_code: code.device_code },
      http,
      options.signal,
    );
    const error = answer.ok ? undefined : oauthErrorCode(answer);
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      intervalMs += SLOW_DOWN_MS;
      continue;
    }
    if (error === "expired_token")
      throw new Error("the code expired before sign-in finished: run npm run graph-login again");
    if (error === "authorization_declined") throw new Error("sign-in was declined");
    const token = parseTokenAnswer(answer);
    if (token.refresh_token === undefined)
      throw new Error("Microsoft gave no refresh token: check the offline_access permission");
    writeTokenFile(
      options.tokenFile,
      {
        version: 1,
        tenant: options.tenantId,
        client_id: options.clientId,
        refresh_token: token.refresh_token,
        scope: token.scope ?? DELEGATED_SCOPE,
        saved_at: new Date(now()).toISOString(),
      },
      options.repoRoot,
    );
    return options.tokenFile;
  }
}
