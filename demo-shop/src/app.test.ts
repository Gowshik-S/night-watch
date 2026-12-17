import { buildFakePdf, type RequestLogLine } from "@night-watch/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildShopApp, logPath, payloadBytes } from "./app.js";
import { SECURITY_HEADERS } from "./http.js";
import { LimitStore } from "./limits.js";
import type { UnsequencedLine } from "./request-log.js";
import { UserStore } from "./users.js";

const BROWSER =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const UPLOAD_MAX = 64 * 1024;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function setup() {
  const lines: RequestLogLine[] = [];
  const slept: number[] = [];
  const limits = new LimitStore({ slowDownMax: 2, slowDownWindowMs: 60_000 });
  const app = buildShopApp({
    limits,
    users: new UserStore(),
    uploadMaxBytes: UPLOAD_MAX,
    requestLog: {
      write: (line: UnsequencedLine) => {
        const full = { ...line, seq: lines.length };
        lines.push(full);
        return full;
      },
    },
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
  });
  apps.push(app);
  return { app, lines, slept, limits };
}

const creds = (username: string) => ({ username, password: ["test", "only", username].join("-") });
const future = () => new Date(Date.now() + 60_000).toISOString();

describe("public routes", () => {
  it("answers /health and /shops with security headers", async () => {
    const { app } = setup();
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok" });
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      expect(health.headers[name]).toBe(value);
    const shops = await app.inject({ method: "GET", url: "/shops" });
    expect(shops.json<{ shops: unknown[] }>().shops.length).toBeGreaterThan(0);
  });

  it("registers and logs in, rejecting duplicates and wrong passwords", async () => {
    const { app } = setup();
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
    const { app } = setup();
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
    const { app } = setup();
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
    const { app } = setup();
    const ok = await app.inject({
      method: "POST",
      url: "/orders",
      payload: { shop_id: "shop-lantern", pages: 10, copies: 2 },
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({
      shop_id: "shop-lantern",
      total_cents: 100,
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
    const { app, slept } = setup();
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
    const { app } = setup();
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
    const { app } = setup();
    const res = await app.inject({ method: "GET", url: "/.env" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not_found" });
  });
});

describe("request log lines", () => {
  it("logs one line per request with visitor, address, sizes and outcome", async () => {
    const { app, lines } = setup();
    await app.inject({
      method: "GET",
      url: "/shops?token=secret",
      headers: { "x-visitor-id": "v-1", "x-address-group": "203.0.113.10", "user-agent": BROWSER },
    });
    await app.inject({ method: "GET", url: "/wp-admin", headers: { "user-agent": "curl/8.5.0" } });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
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
    expect(lines[1]).toMatchObject({
      visitor_id: "anonymous",
      address: "direct",
      path: "/wp-admin",
      status: 404,
      user_agent_class: "script",
      outcome: "error",
    });
  });

  it("records the request size of a POST", async () => {
    const { app, lines } = setup();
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
    const { app, lines, limits } = setup();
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
    const { app, slept, limits } = setup();
    limits.apply("v-up", { action_id: "act-2", kind: "slow_down", expires_at: future() });
    const headers = { "x-visitor-id": "v-up", "content-type": "application/pdf" };
    for (let i = 0; i < 3; i += 1) {
      await app.inject({ method: "POST", url: "/upload", headers, payload: buildFakePdf(1, 2048) });
    }
    expect(slept).toHaveLength(2);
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
