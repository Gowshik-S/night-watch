import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeFetch, fixtureReport, formOf, type FakeAnswer } from "../testing/mail-fixture.js";
import { cleanTempDirs, tempDir } from "../testing/support.js";
import { DeliveryInterrupted } from "./channel.js";
import { readEmailConfig, type EmailConfig } from "./email-config.js";
import { AppOnlyTokens, EXPIRY_MARGIN_MS, tokenFailure } from "./graph-auth.js";
import { postWithRetry } from "./graph-http.js";
import { GraphMailChannel, sendMailBody } from "./graph-mail.js";
import { readTokenFile, writeTokenFile, type GraphTokenFile } from "./graph-token-file.js";

afterEach(cleanTempDirs);

const TENANT = "11111111-2222-3333-4444-555555555555";
const CLIENT = "66666666-7777-8888-9999-000000000000";
const SECRET = "super-secret-value~123";
const ACCESS = "access-token-abc";
const REFRESH = "refresh-token-old";

const appConfig = (extra: Record<string, string> = {}): EmailConfig => {
  const config = readEmailConfig({
    NW_REPORT_EMAIL_TO: "gowri@example.com, ops@example.org",
    NW_REPORT_EMAIL_FROM: "night-watch@example.com",
    NW_GRAPH_TENANT_ID: TENANT,
    NW_GRAPH_CLIENT_ID: CLIENT,
    NW_GRAPH_CLIENT_SECRET: SECRET,
    ...extra,
  });
  if (config === undefined) throw new Error("no config");
  return config;
};

const token = (extra: Record<string, unknown> = {}): FakeAnswer => ({
  status: 200,
  json: { token_type: "Bearer", access_token: ACCESS, expires_in: 3600, ...extra },
});

const fast = { retryDelayMs: 1 };

describe("GraphMailChannel, app-only", () => {
  it("gets a client-credentials token and sends to /users/{from}/sendMail", async () => {
    const fake = fakeFetch([token(), { status: 202 }]);
    const channel = new GraphMailChannel(appConfig(), {
      ...fast,
      fetch: fake.fetch,
      server: "night-box",
      now: () => Date.parse("2026-12-18T06:30:00Z"),
    });
    const detail = await channel.send(fixtureReport());
    expect(detail).toBe("emailed to g…@example.com, o…@example.org");

    const [tokenCall, sendCall] = fake.calls;
    expect(tokenCall?.url).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
    expect(tokenCall?.init.method).toBe("POST");
    expect(tokenCall?.init.redirect).toBe("error");
    expect(tokenCall?.init.headers).toMatchObject({
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(formOf(tokenCall)).toEqual({
      client_id: CLIENT,
      client_secret: SECRET,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    });

    expect(sendCall?.url).toBe(
      "https://graph.microsoft.com/v1.0/users/night-watch%40example.com/sendMail",
    );
    expect(sendCall?.init.headers).toEqual({
      authorization: `Bearer ${ACCESS}`,
      "content-type": "application/json",
    });
    const body = JSON.parse(sendCall?.body ?? "{}") as ReturnType<typeof sendMailBody>;
    expect(body.saveToSentItems).toBe(true);
    expect(body.message.toRecipients).toEqual([
      { emailAddress: { address: "gowri@example.com" } },
      { emailAddress: { address: "ops@example.org" } },
    ]);
    expect(body.message.body.contentType).toBe("HTML");
    expect(body.message.subject).toMatch(/^Night Watch morning report: 2026-12-17 · A busy night/);
    expect(body.message.body.content).toContain("Sent by Night Watch from night-box at");
    expect(body.message.body.content).toContain("<h2");
    expect((sendCall?.body ?? "").length).toBeLessThan(200_000);
  });

  it("reuses the token until shortly before it expires", async () => {
    let nowMs = 0;
    const fake = fakeFetch([token(), { status: 202 }, { status: 202 }, token(), { status: 202 }]);
    const channel = new GraphMailChannel(appConfig(), {
      ...fast,
      fetch: fake.fetch,
      now: () => nowMs,
    });
    await channel.send(fixtureReport());
    nowMs = 3600_000 - EXPIRY_MARGIN_MS - 1;
    await channel.send(fixtureReport());
    expect(fake.calls.filter((c) => c.url.includes("/token"))).toHaveLength(1);
    nowMs = 3600_000 - EXPIRY_MARGIN_MS;
    await channel.send(fixtureReport());
    expect(fake.calls.filter((c) => c.url.includes("/token"))).toHaveLength(2);
  });

  it("gives a clear reason on 401 and 403, and forgets the token", async () => {
    for (const status of [401, 403]) {
      const fake = fakeFetch([
        token(),
        { status, json: { error: { code: "ErrorAccessDenied", message: `token ${ACCESS}` } } },
        token(),
        { status: 202 },
      ]);
      const channel = new GraphMailChannel(appConfig(), { ...fast, fetch: fake.fetch });
      const failed = channel.send(fixtureReport());
      await expect(failed).rejects.toThrow(
        `Graph refused the send (HTTP ${String(status)} ErrorAccessDenied): check the Mail.Send application permission, its admin consent, any application access policy, and that the mailbox n…@example.com exists`,
      );
      await expect(failed).rejects.not.toThrow(ACCESS);
      await channel.send(fixtureReport());
      expect(fake.calls.filter((c) => c.url.includes("/token"))).toHaveLength(2);
    }
  });

  it("retries once on 429, waiting as long as Retry-After asks", async () => {
    const fake = fakeFetch([
      token(),
      { status: 429, headers: { "retry-after": "0.2" } },
      { status: 202 },
    ]);
    const started = Date.now();
    await new GraphMailChannel(appConfig(), { ...fast, fetch: fake.fetch }).send(fixtureReport());
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(fake.calls).toHaveLength(3);
  });

  it("retries a 5xx only once, then fails with the status and code", async () => {
    const fake = fakeFetch([
      token(),
      { status: 503 },
      { status: 503, json: { error: { code: "ServiceUnavailable" } } },
    ]);
    const send = new GraphMailChannel(appConfig(), { ...fast, fetch: fake.fetch }).send(
      fixtureReport(),
    );
    await expect(send).rejects.toThrow("Graph sendMail failed: HTTP 503 ServiceUnavailable");
    expect(fake.calls).toHaveLength(3);
  });

  it("gives up for now when Retry-After is too long", async () => {
    const fake = fakeFetch([token(), { status: 429, headers: { "retry-after": "120" } }]);
    const send = new GraphMailChannel(appConfig(), { ...fast, fetch: fake.fetch }).send(
      fixtureReport(),
    );
    await expect(send).rejects.toThrow("HTTP 429");
    expect(fake.calls).toHaveLength(2);
  });

  it("times out both calls, never retrying a send that may have arrived", async () => {
    const tokenHangs = fakeFetch(["hang", "hang"]);
    await expect(
      new GraphMailChannel(appConfig(), { ...fast, timeoutMs: 30, fetch: tokenHangs.fetch }).send(
        fixtureReport(),
      ),
    ).rejects.toThrow("Microsoft sign-in failed: timed out after 1 s");
    expect(tokenHangs.calls).toHaveLength(2);

    const sendHangs = fakeFetch([token(), "hang"]);
    await expect(
      new GraphMailChannel(appConfig(), { ...fast, timeoutMs: 30, fetch: sendHangs.fetch }).send(
        fixtureReport(),
      ),
    ).rejects.toThrow("Graph sendMail failed: timed out after 1 s");
    expect(sendHangs.calls).toHaveLength(2);
  });

  it("never shows the secret or a token in errors, even when Microsoft echoes them", async () => {
    const fake = fakeFetch([
      {
        status: 401,
        json: {
          error: "invalid_client",
          error_description: `AADSTS7000215: Invalid client secret ${SECRET}`,
          error_codes: [7000215],
        },
      },
    ]);
    const send = new GraphMailChannel(appConfig(), { ...fast, fetch: fake.fetch }).send(
      fixtureReport(),
    );
    await expect(send).rejects.toThrow(
      "Microsoft sign-in failed: HTTP 401 invalid_client (AADSTS7000215); check NW_GRAPH_CLIENT_ID and NW_GRAPH_CLIENT_SECRET",
    );
    await expect(send).rejects.not.toThrow(SECRET);
    expect(tokenFailure({ status: 400, ok: false, json: { error: `bad ${SECRET}` } })).toBe(
      "Microsoft sign-in failed: HTTP 400",
    );
    const noToken = fakeFetch([{ status: 200, json: { expires_in: 10 } }]);
    await expect(
      new AppOnlyTokens(
        { tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET },
        {
          fetch: noToken.fetch,
        },
      ).token(),
    ).rejects.toThrow("answered without an access token");
  });

  it("stops cleanly on shutdown: mid-send it may have arrived", async () => {
    const fake = fakeFetch([token(), "hang"]);
    const stop = new AbortController();
    const send = new GraphMailChannel(appConfig(), { ...fast, fetch: fake.fetch }).send(
      fixtureReport(),
      stop.signal,
    );
    setTimeout(() => {
      stop.abort();
    }, 20);
    await expect(send).rejects.toMatchObject({ name: "DeliveryInterrupted", inFlight: true });

    const stopped = new AbortController();
    stopped.abort();
    await expect(
      postWithRetry(
        {
          label: "x",
          url: "https://graph.microsoft.com/",
          headers: {},
          body: "",
          delivers: true,
          retryNetworkErrors: false,
        },
        { fetch: fakeFetch([]).fetch },
        stopped.signal,
      ),
    ).rejects.toBeInstanceOf(DeliveryInterrupted);
  });

  it("does not retry a send after a network error, but names its kind", async () => {
    const fake = fakeFetch([token(), new TypeError("fetch failed")]);
    await expect(
      new GraphMailChannel(appConfig(), { ...fast, fetch: fake.fetch }).send(fixtureReport()),
    ).rejects.toThrow("Graph sendMail failed: TypeError");
    expect(fake.calls).toHaveLength(2);
  });

  it("refuses to start without the settings its mode needs", () => {
    const partial = readEmailConfig({ NW_REPORT_EMAIL_TO: "a@example.com" });
    if (partial === undefined) throw new Error("no config");
    expect(() => new GraphMailChannel(partial)).toThrow(
      "email is not configured: set NW_GRAPH_TENANT_ID, NW_GRAPH_CLIENT_ID, NW_GRAPH_CLIENT_SECRET, NW_REPORT_EMAIL_FROM",
    );
  });
});

describe("GraphMailChannel, delegated", () => {
  const delegated = (tokenFile: string): EmailConfig => {
    const config = readEmailConfig({
      NW_REPORT_EMAIL_TO: "gowri@example.com",
      NW_GRAPH_MODE: "delegated",
      NW_GRAPH_CLIENT_ID: CLIENT,
      NW_GRAPH_TOKEN_FILE: tokenFile,
    });
    if (config === undefined) throw new Error("no config");
    return config;
  };

  const saved = (extra: Partial<GraphTokenFile> = {}): GraphTokenFile => ({
    version: 1,
    tenant: "consumers",
    client_id: CLIENT,
    refresh_token: REFRESH,
    scope: "Mail.Send",
    saved_at: "2026-12-01T00:00:00.000Z",
    ...extra,
  });

  function tokenFile(data: GraphTokenFile = saved()): string {
    const path = join(tempDir("nw-graph-"), "auth", "graph-token.json");
    writeTokenFile(path, data, undefined);
    return path;
  }

  it("refreshes from the saved token, saves the rotated one (0600) and sends to /me", async () => {
    const path = tokenFile();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
    const fake = fakeFetch([
      token({ refresh_token: "refresh-token-new", scope: "Mail.Send offline_access" }),
      { status: 202 },
    ]);
    const detail = await new GraphMailChannel(delegated(path), {
      ...fast,
      fetch: fake.fetch,
      repoRoot: undefined,
      now: () => Date.parse("2026-12-18T06:30:00Z"),
    }).send(fixtureReport());
    expect(detail).toBe("emailed to g…@example.com");
    expect(fake.calls[0]?.url).toBe(
      "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
    );
    expect(formOf(fake.calls[0])).toEqual({
      client_id: CLIENT,
      grant_type: "refresh_token",
      refresh_token: REFRESH,
      scope: "offline_access Mail.Send",
    });
    expect(fake.calls[1]?.url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    const rotated = readTokenFile(path);
    expect(rotated.refresh_token).toBe("refresh-token-new");
    expect(rotated.saved_at).toBe("2026-12-18T06:30:00.000Z");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(`${path}.${String(process.pid)}.tmp`)).toBe(false);
  });

  it("still sends when the rotated token can't be saved, and says so", async () => {
    const repo = tempDir("nw-repo-");
    const path = join(repo, "graph-token.json");
    writeTokenFile(path, saved(), undefined);
    const fake = fakeFetch([token({ refresh_token: "refresh-token-new" }), { status: 202 }]);
    const detail = await new GraphMailChannel(delegated(path), {
      ...fast,
      fetch: fake.fetch,
      repoRoot: repo,
    }).send(fixtureReport());
    expect(detail).toContain("emailed to g…@example.com; could not save the renewed sign-in");
    expect(detail).not.toContain("refresh-token");
    expect(readTokenFile(path).refresh_token).toBe(REFRESH);
  });

  it("asks to sign in again when there is no saved sign-in, or it is for another app", async () => {
    const missing = join(tempDir("nw-graph-"), "none.json");
    const channel = new GraphMailChannel(delegated(missing), { fetch: fakeFetch([]).fetch });
    await expect(channel.send(fixtureReport())).rejects.toThrow("run npm run graph-login first");
    const broken = join(tempDir("nw-graph-"), "broken.json");
    writeFileSync(broken, `{"refresh_token": "${REFRESH}"}`);
    const send = new GraphMailChannel(delegated(broken), { fetch: fakeFetch([]).fetch }).send(
      fixtureReport(),
    );
    await expect(send).rejects.toThrow("is not a Night Watch sign-in file");
    await expect(send).rejects.not.toThrow(REFRESH);
    const other = tokenFile(saved({ client_id: "someone-else" }));
    await expect(
      new GraphMailChannel(delegated(other), { fetch: fakeFetch([]).fetch }).send(fixtureReport()),
    ).rejects.toThrow("saved for another app or tenant");
  });

  it("explains an expired sign-in and a refused send", async () => {
    const path = tokenFile();
    const expired = fakeFetch([
      { status: 400, json: { error: "invalid_grant", error_codes: [70008] } },
    ]);
    await expect(
      new GraphMailChannel(delegated(path), { ...fast, fetch: expired.fetch }).send(
        fixtureReport(),
      ),
    ).rejects.toThrow(
      "HTTP 400 invalid_grant (AADSTS70008); the saved sign-in expired or was revoked: run npm run graph-login again",
    );
    const refused = fakeFetch([token(), { status: 403 }]);
    await expect(
      new GraphMailChannel(delegated(path), { ...fast, fetch: refused.fetch }).send(
        fixtureReport(),
      ),
    ).rejects.toThrow(
      "Graph refused the send (HTTP 403): check the Mail.Send delegated permission and sign in again with npm run graph-login",
    );
    expect(readFileSync(path, "utf8")).toContain(REFRESH);
  });
});
