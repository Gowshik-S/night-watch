import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeFetch, formOf, type FakeAnswer } from "../testing/mail-fixture.js";
import { cleanTempDirs, tempDir } from "../testing/support.js";
import { DEVICE_CODE_GRANT, deviceCodeLogin, printable, SLOW_DOWN_MS } from "./graph-device.js";
import { graphLoginCli } from "./graph-login.js";
import { readTokenFile, repositoryRoot, tokenFileProblem } from "./graph-token-file.js";

afterEach(cleanTempDirs);

const CLIENT = "66666666-7777-8888-9999-000000000000";
const DEVICE = "device-code-secret";
const REFRESH = "refresh-token-first";

const deviceCode = (extra: Record<string, unknown> = {}): FakeAnswer => ({
  status: 200,
  json: {
    device_code: DEVICE,
    user_code: "ABCD-EFGH",
    verification_uri: "https://microsoft.com/devicelogin",
    expires_in: 900,
    interval: 5,
    message:
      "To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD-EFGH to authenticate.",
    ...extra,
  },
});
const pending = (error: string): FakeAnswer => ({ status: 400, json: { error } });
const granted: FakeAnswer = {
  status: 200,
  json: { access_token: "access", expires_in: 3600, refresh_token: REFRESH, scope: "Mail.Send" },
};

/** A clock that moves forward by each sleep, so polling and expiry run instantly. */
function clock() {
  let nowMs = Date.parse("2026-12-18T06:00:00Z");
  const slept: number[] = [];
  return {
    slept,
    now: () => nowMs,
    sleep: (ms: number) => {
      slept.push(ms);
      nowMs += ms;
      return Promise.resolve(true);
    },
  };
}

function login(answers: FakeAnswer[], tokenFile = join(tempDir("nw-home-"), "graph-token.json")) {
  const fake = fakeFetch(answers);
  const time = clock();
  const printed: string[] = [];
  const run = deviceCodeLogin({
    tenantId: "consumers",
    clientId: CLIENT,
    tokenFile,
    repoRoot: undefined,
    print: (line) => printed.push(line),
    http: { fetch: fake.fetch, retryDelayMs: 1 },
    now: time.now,
    sleep: time.sleep,
  });
  return { run, fake, time, printed, tokenFile };
}

describe("device-code sign-in", () => {
  it("prints Microsoft's message, polls until signed in and saves the refresh token (0600)", async () => {
    const l = login([
      deviceCode(),
      pending("authorization_pending"),
      pending("slow_down"),
      pending("authorization_pending"),
      granted,
    ]);
    expect(await l.run).toBe(l.tokenFile);
    expect(l.printed).toEqual([
      "To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD-EFGH to authenticate.",
    ]);
    expect(l.fake.calls[0]?.url).toBe(
      "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode",
    );
    expect(formOf(l.fake.calls[0])).toEqual({
      client_id: CLIENT,
      scope: "offline_access Mail.Send",
    });
    expect(l.fake.calls[1]?.url).toBe(
      "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
    );
    expect(formOf(l.fake.calls[1])).toEqual({
      client_id: CLIENT,
      grant_type: DEVICE_CODE_GRANT,
      device_code: DEVICE,
    });
    expect(l.time.slept).toEqual([5000, 5000, 5000 + SLOW_DOWN_MS, 5000 + SLOW_DOWN_MS]);
    const saved = readTokenFile(l.tokenFile);
    expect(saved).toMatchObject({
      version: 1,
      tenant: "consumers",
      client_id: CLIENT,
      refresh_token: REFRESH,
      scope: "Mail.Send",
    });
    expect(statSync(l.tokenFile).mode & 0o777).toBe(0o600);
    expect(l.printed.join("\n")).not.toContain(REFRESH);
  });

  it("stops when the code expires, by Microsoft's answer or by the clock", async () => {
    await expect(login([deviceCode(), pending("expired_token")]).run).rejects.toThrow(
      "the code expired before sign-in finished",
    );
    const slow = login([
      deviceCode({ expires_in: 12 }),
      ...Array.from({ length: 5 }, () => pending("authorization_pending")),
    ]);
    await expect(slow.run).rejects.toThrow("the code expired");
    expect(slow.fake.calls).toHaveLength(3);
    const declined = login([deviceCode(), pending("authorization_declined")]);
    await expect(declined.run).rejects.toThrow("sign-in was declined");
    expect(existsSync(declined.tokenFile)).toBe(false);
  });

  it("explains a refused start, a broken answer and a missing refresh token", async () => {
    await expect(
      login([{ status: 400, json: { error: "unauthorized_client", error_codes: [7000218] } }]).run,
    ).rejects.toThrow('turn on "Allow public client flows"');
    await expect(login([{ status: 200, json: { nope: 1 } }]).run).rejects.toThrow(
      "without a device code",
    );
    await expect(
      login([deviceCode(), { status: 200, json: { access_token: "a", expires_in: 60 } }]).run,
    ).rejects.toThrow("no refresh token");
  });

  it("builds its own message when Microsoft sends none, on one printable line", async () => {
    const l = login([deviceCode({ message: undefined }), granted]);
    await l.run;
    expect(l.printed[0]).toBe(
      "To sign in, use a web browser to open https://microsoft.com/devicelogin and enter the code ABCD-EFGH to authenticate.",
    );
    expect(printable("a\u001b[31m\nb\u007f")).toBe("a [31m b");
  });

  it("stops when the wait is interrupted", async () => {
    const fake = fakeFetch([deviceCode()]);
    await expect(
      deviceCodeLogin({
        tenantId: "consumers",
        clientId: CLIENT,
        tokenFile: join(tempDir("nw-home-"), "t.json"),
        repoRoot: undefined,
        print: () => undefined,
        http: { fetch: fake.fetch },
        sleep: () => Promise.resolve(false),
      }),
    ).rejects.toThrow("sign-in stopped");
  });

  it("refuses a token file inside the repository before asking Microsoft", async () => {
    const repo = tempDir("nw-repo-");
    const fake = fakeFetch([deviceCode()]);
    await expect(
      deviceCodeLogin({
        tenantId: "consumers",
        clientId: CLIENT,
        tokenFile: join(repo, "secrets", "graph-token.json"),
        repoRoot: repo,
        print: () => undefined,
        http: { fetch: fake.fetch },
      }),
    ).rejects.toThrow("is inside the repository");
    expect(fake.calls).toHaveLength(0);
  });
});

describe("token file location", () => {
  it("finds the repository and tells inside from outside", () => {
    const root = repositoryRoot();
    expect(root).toBeDefined();
    expect(existsSync(join(root ?? "", "AGENTS.md"))).toBe(true);
    const repo = tempDir("nw-repo-");
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "a", "b"), { recursive: true });
    expect(repositoryRoot(join(repo, "a", "b"))).toBe(repo);
    expect(repositoryRoot(tempDir("nw-none-"))).toBeUndefined();
    expect(tokenFileProblem(join(repo, "a", "t.json"), repo)).toContain("inside the repository");
    expect(tokenFileProblem(repo, repo)).toContain("inside the repository");
    expect(tokenFileProblem(join(tempDir("nw-home-"), "t.json"), repo)).toBeUndefined();
    expect(tokenFileProblem(join(repo, "t.json"), undefined)).toBeUndefined();
  });
});

describe("npm run graph-login", () => {
  function io() {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
  }

  it("signs in with the settings from the environment", async () => {
    const home = tempDir("nw-home-");
    const fake = fakeFetch([deviceCode(), granted]);
    const time = clock();
    const o = io();
    const code = await graphLoginCli(
      {
        NW_GRAPH_MODE: "delegated",
        NW_GRAPH_CLIENT_ID: CLIENT,
        NW_GRAPH_TENANT_ID: "",
        NW_GRAPH_TOKEN_FILE: join(home, "graph-token.json"),
      },
      o.io,
      { http: { fetch: fake.fetch }, now: time.now, sleep: time.sleep, repoRoot: undefined },
    );
    expect(code).toBe(0);
    expect(o.err).toEqual([]);
    expect(o.out[1]).toBe(
      `signed in: the sign-in token is saved in ${join(home, "graph-token.json")} (readable by you only)`,
    );
    expect(fake.calls[0]?.url).toContain("/consumers/");
  });

  it("refuses bad settings and reports a failed sign-in", async () => {
    const o = io();
    expect(await graphLoginCli({ NW_GRAPH_CLIENT_ID: "nope" }, o.io)).toBe(2);
    expect(o.err[0]).toContain("NW_GRAPH_CLIENT_ID");
    const repo = tempDir("nw-repo-");
    const failed = io();
    expect(
      await graphLoginCli(
        { NW_GRAPH_CLIENT_ID: CLIENT, NW_GRAPH_TOKEN_FILE: join(repo, "t.json") },
        failed.io,
        { repoRoot: repo },
      ),
    ).toBe(1);
    expect(failed.err[0]).toContain('NW_GRAPH_MODE is not "delegated"');
    expect(failed.err[1]).toContain("graph-login failed:");
    expect(failed.err[1]).toContain("inside the repository");
  });
});
