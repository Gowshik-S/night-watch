import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildInternalApp, tokenMatches } from "./internal.js";
import { LimitStore } from "./limits.js";

/** A fake token built at run time; tests never use real secrets. */
const TOKEN = ["internal", "test", "token", "0123456789"].join("-");
const auth = { authorization: `Bearer ${TOKEN}` };

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function setup() {
  const limits = new LimitStore({ slowDownMax: 2, slowDownWindowMs: 60_000 });
  const app = buildInternalApp({ limits, token: TOKEN });
  apps.push(app);
  return { app, limits };
}

const future = (ms = 60_000) => new Date(Date.now() + ms).toISOString();

describe("token check", () => {
  it("accepts only the exact bearer token", () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
    expect(tokenMatches("Bearer ", "")).toBe(false);
  });
});

describe("internal limits API", () => {
  it("rejects requests without the right token", async () => {
    const { app } = setup();
    const none = await app.inject({ method: "GET", url: "/internal/limits" });
    expect(none.statusCode).toBe(401);
    expect(none.json()).toEqual({ error: "unauthorized" });
    const wrong = await app.inject({
      method: "GET",
      url: "/internal/limits",
      headers: { authorization: "Bearer nope" },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it("applies a limit once, lists it, and treats a repeat as a no-op", async () => {
    const { app } = setup();
    const payload = { action_id: "act-1", kind: "slow_down", expires_at: future() };
    const first = await app.inject({
      method: "PUT",
      url: "/internal/limits/v-1",
      headers: auth,
      payload,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({
      applied: true,
      limit: { visitor_id: "v-1", action_id: "act-1" },
    });
    const again = await app.inject({
      method: "PUT",
      url: "/internal/limits/v-1",
      headers: auth,
      payload,
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ applied: false, limit: { action_id: "act-1" } });
    const list = await app.inject({ method: "GET", url: "/internal/limits", headers: auth });
    expect(list.json<{ limits: unknown[] }>().limits).toHaveLength(1);
  });

  it("reports a repeat after removal with a null limit", async () => {
    const { app } = setup();
    const payload = { action_id: "act-1", kind: "trap", expires_at: future() };
    await app.inject({ method: "PUT", url: "/internal/limits/v-1", headers: auth, payload });
    const removed = await app.inject({
      method: "DELETE",
      url: "/internal/limits/v-1",
      headers: auth,
    });
    expect(removed.json()).toEqual({ removed: true });
    const again = await app.inject({
      method: "PUT",
      url: "/internal/limits/v-1",
      headers: auth,
      payload,
    });
    expect(again.json()).toEqual({ applied: false, limit: null });
    const gone = await app.inject({ method: "DELETE", url: "/internal/limits/v-1", headers: auth });
    expect(gone.json()).toEqual({ removed: false });
  });

  it("rejects action_id conflicts, bad expiries, bad bodies and bad visitor IDs", async () => {
    const { app } = setup();
    await app.inject({
      method: "PUT",
      url: "/internal/limits/v-1",
      headers: auth,
      payload: { action_id: "act-1", kind: "trap", expires_at: future() },
    });
    const conflict = await app.inject({
      method: "PUT",
      url: "/internal/limits/v-2",
      headers: auth,
      payload: { action_id: "act-1", kind: "trap", expires_at: future() },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ error: "action_id_conflict" });

    const past = await app.inject({
      method: "PUT",
      url: "/internal/limits/v-3",
      headers: auth,
      payload: { action_id: "act-3", kind: "trap", expires_at: future(-1000) },
    });
    expect(past.statusCode).toBe(400);
    expect(past.json()).toMatchObject({
      error: "invalid_request",
      reason: expect.stringMatching(/future/) as unknown,
    });

    const badKind = await app.inject({
      method: "PUT",
      url: "/internal/limits/v-3",
      headers: auth,
      payload: { action_id: "act-4", kind: "ban", expires_at: future() },
    });
    expect(badKind.statusCode).toBe(400);
    expect(badKind.json()).toMatchObject({ error: "invalid_request" });

    const badVisitor = await app.inject({
      method: "PUT",
      url: `/internal/limits/${encodeURIComponent("bad visitor")}`,
      headers: auth,
      payload: { action_id: "act-5", kind: "trap", expires_at: future() },
    });
    expect(badVisitor.statusCode).toBe(400);
  });

  it("shares its store with the public shop's limits", async () => {
    const { app, limits } = setup();
    await app.inject({
      method: "PUT",
      url: "/internal/limits/v-9",
      headers: auth,
      payload: { action_id: "act-9", kind: "slow_down", expires_at: future() },
    });
    expect(limits.get("v-9")?.kind).toBe("slow_down");
  });
});
