import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TRAP_LOG_FILE,
  decoyKeyId,
  newDecoyKey,
  trapLogLineSchema,
  type TrapLogLine,
} from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PORT,
  MAX_TARPIT_MS,
  SERVICE_NAME,
  TrapLog,
  fakeAnswer,
  fakeOrders,
  fakeUsers,
  readTrapConfig,
  start,
  tarpitDelay,
  type RunningTrap,
} from "./index.js";
import { bodyPreview, recordHeaders, recordPath, visitorFrom } from "./trap-log.js";

const dirs: string[] = [];
const traps: RunningTrap[] = [];

afterEach(async () => {
  await Promise.all(traps.splice(0).map((trap) => trap.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nw-trap-"));
  dirs.push(dir);
  return dir;
}

async function startTrap(env: Record<string, string> = {}): Promise<RunningTrap & { dir: string }> {
  const dir = tempDir();
  const trap = await start(
    {
      PORT: "0",
      NW_TRAP_LOG_DIR: dir,
      NW_TRAP_DELAY_MS: "0",
      NW_TRAP_JITTER_MS: "0",
      ...env,
    },
    { onSignals: false },
  );
  traps.push(trap);
  return { ...trap, dir };
}

function records(dir: string): TrapLogLine[] {
  return readFileSync(join(dir, TRAP_LOG_FILE), "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => trapLogLineSchema.parse(JSON.parse(line)));
}

/** One request on its own connection, resolving with the status or the connection error. */
function rawGet(url: string, path: string): Promise<number | string> {
  return new Promise((resolve) => {
    const req = httpRequest(new URL(path, url), { agent: false }, (res) => {
      res.resume();
      res.on("end", () => {
        resolve(res.statusCode ?? 0);
      });
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code ?? "error");
    });
    req.end();
  });
}

describe("trap configuration", () => {
  it("has defaults, and refuses settings out of bounds", () => {
    expect(DEFAULT_PORT).toBe(3001);
    expect(readTrapConfig({})).toMatchObject({
      port: 3001,
      host: "127.0.0.1",
      logDir: "trap-logs",
      delayMs: 1_500,
      maxConnections: 32,
    });
    expect(() => readTrapConfig({ NW_TRAP_DELAY_MS: "999999" })).toThrow();
    expect(() => readTrapConfig({ NW_TRAP_MAX_CONNECTIONS: "0" })).toThrow();
  });

  it("keeps every tarpit delay within its bound", () => {
    expect(tarpitDelay(1_000, 500, () => 0)).toBe(1_000);
    expect(tarpitDelay(1_000, 500, () => 1)).toBe(1_500);
    expect(tarpitDelay(1_000, 500, () => 7)).toBe(1_500);
    expect(tarpitDelay(-5, -5, () => 0.5)).toBe(0);
    expect(tarpitDelay(MAX_TARPIT_MS, MAX_TARPIT_MS, () => 1)).toBe(MAX_TARPIT_MS);
  });
});

describe("fake admin pages", () => {
  it("shows only made-up data", () => {
    for (const user of fakeUsers()) expect(user.email).toMatch(/\.invalid$/);
    for (const order of fakeOrders()) expect(order.customer).toMatch(/\.invalid$/);
    const dashboard = fakeAnswer("GET", "/admin/dashboard?x=1");
    expect(dashboard.status).toBe(200);
    expect(JSON.parse(dashboard.body)).toMatchObject({ users: fakeUsers(), orders: fakeOrders() });
    expect(fakeAnswer("GET", "/admin/export").body).toMatch(/^id,customer,pages/);
    expect(fakeAnswer("GET", "/wp-login.php").body).toContain("<form");
    expect(fakeAnswer("GET", "/").body).toContain("Sign in");
    expect(JSON.parse(fakeAnswer("POST", "/admin/login").body)).toMatchObject({ ok: true });
    expect(fakeAnswer("GET", "/robots.txt").status).toBe(404);
  });

  it("records headers without cookie or authorization values, and bounded bodies", () => {
    const headers = recordHeaders({
      cookie: "session=secret",
      authorization: "Bearer secret",
      "user-agent": "scan\u0007ner",
      accept: ["a", "b"],
      skipped: undefined,
    });
    expect(headers).toEqual({
      cookie: "[redacted]",
      authorization: "[redacted]",
      "user-agent": "scan?ner",
      accept: "a, b",
    });
    expect(bodyPreview(Buffer.alloc(2_000, 0x41))).toHaveLength(512);
    expect(bodyPreview("x".repeat(600))).toHaveLength(512);
    expect(bodyPreview({ a: 1 })).toBe("");
    expect(visitorFrom(["v-1", "v-2"])).toBe("v-1");
    expect(visitorFrom("bad id!")).toBeNull();
    expect(recordPath("")).toBe("/");
  });

  it("redacts credential headers, query fields, body fields and decoy keys before writing", () => {
    const key = newDecoyKey();
    const marker = `[decoy-key:${decoyKeyId(key)}]`;
    expect(
      recordHeaders({
        "x-api-key": key,
        "x-auth-token": "abc",
        "x-session-id": "s1",
        "proxy-authorization": "Basic abc",
        referer: `https://shop.invalid/?k=${key}`,
        accept: "text/html",
      }),
    ).toEqual({
      "x-api-key": marker,
      "x-auth-token": "[redacted]",
      "x-session-id": "[redacted]",
      "proxy-authorization": "[redacted]",
      referer: `https://shop.invalid/?k=${marker}`,
      accept: "text/html",
    });
    expect(recordPath(`/admin?user=a&pass=b&api_key=${key}`)).toBe(
      `/admin?user=a&pass=[redacted]&api_key=${marker}`,
    );
    const fake = "fake-pw-value";
    expect(bodyPreview(Buffer.from(`user=admin&pwd=${fake}`))).toBe("user=admin&pwd=[redacted]");
    expect(bodyPreview(JSON.stringify({ username: "admin", secret: fake, note: key }))).toBe(
      `{"username":"admin","secret":"[redacted]","note":"${marker}"}`,
    );
    // A long body: the password straddling the preview cut is still replaced whole.
    const long = bodyPreview(`${"a".repeat(500)}&password=${"z".repeat(40)}`);
    expect(long).toHaveLength(512);
    expect(long).not.toContain("z");
  });

  it("stops writing at the log size cap and counts what it dropped", () => {
    const dir = tempDir();
    const log = new TrapLog(dir, 1024);
    const line = {
      ts: new Date(0).toISOString(),
      visitor_id: null,
      method: "GET",
      path: `/${"a".repeat(400)}`,
      status: 404,
      headers: {},
      body_bytes: 0,
      body_preview: "",
      delay_ms: 0,
    };
    for (let i = 0; i < 5; i += 1) log.write(line);
    log.close();
    log.write(line);
    expect(records(dir).length).toBeLessThan(5);
    expect(log.dropped).toBeGreaterThan(0);
  });
});

describe("the trap app", () => {
  it("answers health checks without logging them, and records every other request", async () => {
    const trap = await startTrap();
    const health = await fetch(`${trap.url}/health`);
    expect(await health.json()).toEqual({ service: SERVICE_NAME, status: "ok" });
    const login = await fetch(`${trap.url}/wp-admin`, {
      headers: {
        "x-visitor-id": "v-scanner",
        cookie: "a=b",
        authorization: "Bearer nope",
      },
    });
    expect(login.status).toBe(200);
    expect(login.headers.get("server")).toBe("nginx");
    const posted = await fetch(`${trap.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-visitor-id": "v-scanner" },
      body: JSON.stringify({ username: "admin", password: "x".repeat(1_000) }),
    });
    expect(await posted.json()).toMatchObject({ ok: true });
    const lines = records(trap.dir);
    expect(lines.map((l) => [l.method, l.path, l.visitor_id])).toEqual([
      ["GET", "/wp-admin", "v-scanner"],
      ["POST", "/admin/login", "v-scanner"],
    ]);
    expect(lines[0]?.headers).toMatchObject({ cookie: "[redacted]", authorization: "[redacted]" });
    expect(lines[1]?.body_bytes).toBeGreaterThan(1_000);
    expect(lines[1]?.body_preview).toBe('{"username":"admin","password":"[redacted]"}');
    expect(lines[1]?.body_preview.startsWith('{"username":"admin"')).toBe(true);
  });

  it("honours the tarpit", async () => {
    const trap = await startTrap({ NW_TRAP_DELAY_MS: "150", NW_TRAP_JITTER_MS: "0" });
    const started = Date.now();
    const response = await fetch(`${trap.url}/phpmyadmin`);
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(records(trap.dir)[0]?.delay_ms).toBe(150);
  });

  it("caps the body size without revealing anything", async () => {
    const trap = await startTrap({ NW_TRAP_MAX_BODY_BYTES: "1024" });
    const response = await fetch(`${trap.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.alloc(8_192, 0x42),
    });
    expect(response.status).toBe(413);
    const text = await response.text();
    expect(text).toContain("Not Found");
    expect(text).not.toMatch(/error|stack|fastify/i);
    expect(records(trap.dir)[0]).toMatchObject({
      status: 413,
      body_bytes: 8_192,
      body_preview: "",
    });
  });

  it("caps concurrent connections", async () => {
    const trap = await startTrap({ NW_TRAP_MAX_CONNECTIONS: "1", NW_TRAP_DELAY_MS: "300" });
    const results = await Promise.all([
      rawGet(trap.url, "/admin"),
      rawGet(trap.url, "/admin"),
      rawGet(trap.url, "/admin"),
    ]);
    expect(results.filter((r) => r === 200)).toHaveLength(1);
    expect(results.filter((r) => r !== 200).length).toBe(2);
  });
});
