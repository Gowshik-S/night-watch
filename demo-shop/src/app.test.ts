import { buildFakePdf, type RequestLogLine } from "@night-watch/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildShopApp, isLocalHealthCheck, logPath, payloadBytes } from "./app.js";
import { SECURITY_HEADERS } from "./http.js";
import { LimitStore } from "./limits.js";
import { LoginGuard } from "./login-guard.js";
import type { UnsequencedLine } from "./request-log.js";
import { UserStore } from "./users.js";

const BROWSER =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const UPLOAD_MAX = 64 * 1024;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const BOOT = "0123456789abcdef";
/** A visitor from elsewhere on the network (inject defaults to 127.0.0.1). */
const REMOTE = "198.51.100.20";

async function setup(
  options: {
    users?: UserStore;
    loginGuard?: LoginGuard;
    maxConcurrentUploads?: number;
    sleep?: () => Promise<unknown>;
  } = {},
) {
  const lines: RequestLogLine[] = [];
  const slept: number[] = [];
  const limits = new LimitStore({ slowDownMax: 2, slowDownWindowMs: 60_000 });
  const app = buildShopApp({
    limits,
    bootId: BOOT,
    users: options.users ?? (await UserStore.create()),
    ...(options.loginGuard === undefined ? {} : { loginGuard: options.loginGuard }),
    uploadMaxBytes: UPLOAD_MAX,
    ...(options.maxConcurrentUploads === undefined
      ? {}
      : { maxConcurrentUploads: options.maxConcurrentUploads }),
    health: () => ({ status: "ok", boot_id: BOOT }),
    requestLog: {
      write: (line: UnsequencedLine) => {
        const full = { ...line, boot_id: BOOT, seq: lines.length };
        lines.push(full);
        return full;
      },
    },
    sleep: (ms) => {
      slept.push(ms);
      return options.sleep?.() ?? Promise.resolve();
    },
  });
  apps.push(app);
  return { app, lines, slept, limits };
}

const creds = (username: string) => ({ username, password: ["test", "only", username].join("-") });
const future = () => new Date(Date.now() + 60_000).toISOString();

describe("public routes", () => {
  it("answers /health and /shops with security headers", async () => {
    const { app } = await setup();
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok", boot_id: BOOT });
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      expect(health.headers[name]).toBe(value);
    const shops = await app.inject({ method: "GET", url: "/shops" });
    expect(shops.json<{ shops: unknown[] }>().shops.length).toBeGreaterThan(0);
  });

  it("registers and logs in, rejecting duplicates and wrong passwords", async () => {
    const { app } = await setup();
    const alice = creds("alice");
    expect(
      (await app.inject({ method: "POST", url: "/auth/register", payload: alice })).statusCode,
    ).toBe(201);
    const again = await app.inject({ method: "POST", url: "/auth/register", payload: alice });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: "username_taken" });
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: alice });
    expect(login.statusCode).toBe(200);
    expect(login.json<{ token: string }>().token).toMatch(/^[0-9a-f]{48}$/);
    const wrong = await app.inject({ method: "POST", url: "/auth/login", payload: creds("bob") });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toEqual({ error: "invalid_credentials" });
  });

  it("rejects invalid bodies with details and no echo of the input", async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { username: "a", password: "x" },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; details: { path: string }[] }>();
    expect(body.error).toBe("invalid_request");
    expect(body.details.map((d) => d.path)).toEqual(
      expect.arrayContaining(["username", "password"]),
    );
    expect(res.body).not.toContain('"x"');
  });

  it("answers malformed JSON with a 400 and no stack trace", async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/orders",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "bad_request" });
    expect(res.body).not.toMatch(/at .*\.js/);
  });

  it("places orders and rejects unknown shops", async () => {
    const { app } = await setup();
    const ok = await app.inject({
      method: "POST",
      url: "/orders",
      payload: { shop_id: "shop-lantern", pages: 10, copies: 2 },
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({
      shop_id: "shop-lantern",
      total_cents: 3000,
      status: "received",
    });
    const missing = await app.inject({
      method: "POST",
      url: "/orders",
      payload: { shop_id: "nope", pages: 1, copies: 1 },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "shop_not_found" });
  });

  it("accepts PDFs, simulates work by size, and refuses other files", async () => {
    const { app, slept } = await setup();
    const pdf = buildFakePdf(4, 20 * 1024);
    const ok = await app.inject({
      method: "POST",
      url: "/upload",
      headers: { "content-type": "application/pdf" },
      payload: pdf,
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ pages: 4, bytes: pdf.length });
    expect(slept[0]).toBeGreaterThan(0);

    const fake = await app.inject({
      method: "POST",
      url: "/upload",
      headers: { "content-type": "application/pdf" },
      payload: Buffer.from("<html>not a pdf</html>"),
    });
    expect(fake.statusCode).toBe(415);
    expect(fake.json()).toEqual({ error: "pdf_required" });

    const json = await app.inject({ method: "POST", url: "/upload", payload: { file: "x" } });
    expect(json.statusCode).toBe(415);

    const text = await app.inject({
      method: "POST",
      url: "/upload",
      headers: { "content-type": "text/plain" },
      payload: "hi",
    });
    expect(text.statusCode).toBe(415);
  });

  it("refuses uploads over the size limit", async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/upload",
      headers: { "content-type": "application/pdf" },
      payload: buildFakePdf(1, UPLOAD_MAX + 1),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ error: "payload_too_large" });
  });

  it("answers unknown paths with a JSON 404", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/.env" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not_found" });
  });
});

describe("request log lines", () => {
  it("logs one line per request with visitor, address, sizes and outcome", async () => {
    const { app, lines } = await setup();
    await app.inject({
      method: "GET",
      url: "/shops?token=secret",
      headers: { "x-visitor-id": "v-1", "x-address-group": "203.0.113.10", "user-agent": BROWSER },
    });
    await app.inject({ method: "GET", url: "/wp-admin", headers: { "user-agent": "curl/8.5.0" } });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      boot_id: BOOT,
      seq: 0,
      visitor_id: "v-1",
      address: "203.0.113.10",
      method: "GET",
      path: "/shops",
      status: 200,
      req_bytes: 0,
      user_agent_class: "browser",
      outcome: "ok",
    });
    expect(lines[0]?.res_bytes).toBeGreaterThan(0);
    expect(lines[0]?.duration_ms).toBeGreaterThanOrEqual(0);
    expect(lines[1]?.visitor_id).toMatch(/^anon-01234567-\d+$/);
    expect(lines[1]).toMatchObject({
      address: "direct",
      path: "/wp-admin",
      status: 404,
      user_agent_class: "script",
      outcome: "error",
    });
  });

  it("neither logs nor limits health checks from this machine, but logs remote ones", async () => {
    const { app, lines, limits } = await setup();
    const local = await app.inject({ method: "GET", url: "/health" });
    expect(local.statusCode).toBe(200);
    expect(lines).toHaveLength(0);
    limits.apply("v-hc", { action_id: "act-hc", kind: "slow_down", expires_at: future() });
    for (let i = 0; i < 5; i += 1) {
      const res = await app.inject({
        method: "GET",
        url: "/health",
        headers: { "x-visitor-id": "v-hc" },
      });
      expect(res.statusCode).toBe(200);
    }
    expect(lines).toHaveLength(0);
    await app.inject({ method: "GET", url: "/health", remoteAddress: REMOTE });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ path: "/health", status: 200 });
  });

  it("gives requests without a visitor header a per-connection ID, so one limit can't hit everyone", async () => {
    const { app, lines, limits } = await setup();
    await app.inject({ method: "GET", url: "/shops", remoteAddress: REMOTE });
    await app.inject({ method: "GET", url: "/shops", remoteAddress: REMOTE });
    await app.inject({
      method: "GET",
      url: "/shops",
      headers: { "x-visitor-id": "not valid!" },
      remoteAddress: REMOTE,
    });
    const [first, second, invalid] = lines.map((l) => l.visitor_id);
    expect(first).toMatch(/^anon-/);
    expect(second).toMatch(/^anon-/);
    expect(first).not.toBe(second);
    expect(invalid).toMatch(/^invalid-/);
    // Limiting the first anonymous connection leaves the next anonymous visitor alone.
    limits.apply(first ?? "", { action_id: "act-anon", kind: "slow_down", expires_at: future() });
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({ method: "GET", url: "/shops", remoteAddress: REMOTE });
      expect(res.statusCode).toBe(200);
    }
  });

  it("recognises local health checks only for GET /health from loopback", () => {
    expect(isLocalHealthCheck("GET", "/health", "127.0.0.1")).toBe(true);
    expect(isLocalHealthCheck("GET", "/health?x=1", "::1")).toBe(true);
    expect(isLocalHealthCheck("GET", "/health", REMOTE)).toBe(false);
    expect(isLocalHealthCheck("POST", "/health", "127.0.0.1")).toBe(false);
    expect(isLocalHealthCheck("GET", "/shops", "127.0.0.1")).toBe(false);
    // In Docker the healthcheck connects to the shop's own network address.
    expect(isLocalHealthCheck("GET", "/health", "10.0.0.5", "10.0.0.5")).toBe(true);
    expect(isLocalHealthCheck("GET", "/health", REMOTE, "10.0.0.5")).toBe(false);
    expect(isLocalHealthCheck("GET", "/health", undefined, undefined)).toBe(false);
  });

  it("records the request size of a POST", async () => {
    const { app, lines } = await setup();
    const payload = JSON.stringify({ shop_id: "shop-owl", pages: 1, copies: 1 });
    await app.inject({
      method: "POST",
      url: "/orders",
      headers: { "content-type": "application/json" },
      payload,
    });
    expect(lines[0]?.req_bytes).toBe(Buffer.byteLength(payload));
  });
});

describe("limits on the public shop", () => {
  it("returns 429 with Retry-After for a slowed-down visitor and logs it as limited", async () => {
    const { app, lines, limits } = await setup();
    limits.apply("v-flood", { action_id: "act-1", kind: "slow_down", expires_at: future() });
    const headers = { "x-visitor-id": "v-flood" };
    for (let i = 0; i < 2; i += 1) {
      expect((await app.inject({ method: "GET", url: "/shops", headers })).statusCode).toBe(200);
    }
    const limited = await app.inject({ method: "GET", url: "/shops", headers });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(limited.json()).toEqual({ error: "too_many_requests" });
    expect(lines.at(-1)).toMatchObject({ status: 429, outcome: "limited" });
    expect(
      (await app.inject({ method: "GET", url: "/shops", headers: { "x-visitor-id": "v-other" } }))
        .statusCode,
    ).toBe(200);
  });

  it("rejects a limited upload before doing any work", async () => {
    const { app, slept, limits } = await setup();
    limits.apply("v-up", { action_id: "act-2", kind: "slow_down", expires_at: future() });
    const headers = { "x-visitor-id": "v-up", "content-type": "application/pdf" };
    for (let i = 0; i < 3; i += 1) {
      await app.inject({ method: "POST", url: "/upload", headers, payload: buildFakePdf(1, 2048) });
    }
    expect(slept).toHaveLength(2);
  });
});

describe("failed-login limit", () => {
  const wrongFor = (username: string) => ({ username, password: "not-the-password" });
  const login = (app: FastifyInstance, visitor: string, payload: object) =>
    app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { "x-visitor-id": visitor },
      payload,
    });

  it("refuses a password-guessing visitor with 429 and Retry-After until the window passes", async () => {
    let nowMs = 1_000_000;
    const loginGuard = new LoginGuard({ now: () => nowMs });
    const { app, lines } = await setup({ loginGuard });
    await app.inject({ method: "POST", url: "/auth/register", payload: creds("alice") });
    const statuses: number[] = [];
    for (let i = 0; i < 24; i += 1)
      statuses.push((await login(app, "v-guesser", wrongFor("alice"))).statusCode);
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(new Set(statuses.slice(5))).toEqual(new Set([429]));

    // Even the right password is refused while the limit holds, so a guess learns nothing.
    const refused = await login(app, "v-guesser", creds("alice"));
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual({ error: "too_many_requests" });
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect(Number(refused.headers["retry-after"])).toBeLessThanOrEqual(60);
    expect(lines.at(-1)).toMatchObject({ status: 429, outcome: "limited" });

    nowMs += 60_000;
    expect((await login(app, "v-guesser", creds("alice"))).statusCode).toBe(200);
  });

  it("limits one account guessed at from many visitors", async () => {
    const { app } = await setup();
    await app.inject({ method: "POST", url: "/auth/register", payload: creds("carol") });
    for (let i = 0; i < 10; i += 1)
      expect((await login(app, `v-bot-${String(i)}`, wrongFor("carol"))).statusCode).toBe(401);
    expect((await login(app, "v-bot-10", wrongFor("carol"))).statusCode).toBe(429);
    // Other accounts are untouched.
    await app.inject({ method: "POST", url: "/auth/register", payload: creds("dave") });
    expect((await login(app, "v-bot-10", creds("dave"))).statusCode).toBe(200);
  });

  it("lets a class of students mistype once or twice and still log in, many times", async () => {
    const { app } = await setup();
    for (let s = 0; s < 6; s += 1) {
      const name = `student${String(s)}`;
      const visitor = `v-student-${String(s)}`;
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/auth/register",
            headers: { "x-visitor-id": visitor },
            payload: creds(name),
          })
        ).statusCode,
      ).toBe(201);
      for (let miss = 0; miss < s % 3; miss += 1)
        expect((await login(app, visitor, wrongFor(name))).statusCode).toBe(401);
      // Successful logins never count.
      for (let ok = 0; ok < 6; ok += 1)
        expect((await login(app, visitor, creds(name))).statusCode).toBe(200);
    }
  });

  it("limits the sign-in form too", async () => {
    const { app } = await setup();
    const form = (password: string) =>
      app.inject({
        method: "POST",
        url: "/auth/login",
        headers: {
          "x-visitor-id": "v-form",
          "content-type": "application/x-www-form-urlencoded",
          accept: "text/html",
          "user-agent": BROWSER,
        },
        payload: new URLSearchParams({ username: "erin", password }).toString(),
      });
    for (let i = 0; i < 5; i += 1) expect((await form(`wrong-guess-${String(i)}`)).statusCode).toBe(401);
    const refused = await form("wrong-guess-5");
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect(refused.headers["content-type"]).toMatch(/^text\/html/);
  });
});

describe("self-protection", () => {
  it("answers 503 with Retry-After when every upload slot is busy", async () => {
    let finish: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { app } = await setup({ maxConcurrentUploads: 1, sleep: () => gate });
    const upload = () =>
      app.inject({
        method: "POST",
        url: "/upload",
        headers: { "content-type": "application/pdf" },
        payload: buildFakePdf(1, 2048),
      });
    const slow = upload();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const busy = await upload();
    expect(busy.statusCode).toBe(503);
    expect(busy.headers["retry-after"]).toBe("1");
    expect(busy.json()).toEqual({ error: "server_busy" });
    finish();
    expect((await slow).statusCode).toBe(201);
    // The slot is free again once the first upload is done.
    expect((await upload()).statusCode).toBe(201);
  });

  it("answers 503 when every password-hash slot is busy", async () => {
    const { app } = await setup({ users: await UserStore.create(10, 1) });
    const results = await Promise.all(
      ["one", "two", "three"].map((name) =>
        app.inject({ method: "POST", url: "/auth/register", payload: creds(name) }),
      ),
    );
    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses).toContain(201);
    expect(statuses).toContain(503);
  });

  it("does not echo unknown field names in a 400", async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/orders",
      payload: { shop_id: "shop-owl", pages: 1, copies: 1, "ignore-all-rules": true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: "invalid_request",
      details: [{ path: "", message: "unknown field(s)" }],
    });
    expect(res.body).not.toContain("ignore-all-rules");
  });
});

describe("helpers", () => {
  it("strips query strings from logged paths", () => {
    expect(logPath("/shops?x=1")).toBe("/shops");
    expect(logPath("?x=1")).toBe("/");
    expect(logPath(`/${"a".repeat(5000)}`)).toHaveLength(2048);
  });

  it("measures payloads", () => {
    expect(payloadBytes("héllo", undefined)).toBe(6);
    expect(payloadBytes(Buffer.alloc(3), undefined)).toBe(3);
    expect(payloadBytes(null, "42")).toBe(42);
    expect(payloadBytes(null, "nope")).toBe(0);
    expect(payloadBytes(undefined, undefined)).toBe(0);
  });
});
