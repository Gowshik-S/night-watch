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

const BOOT = "0123456789abcdef";

function setup() {
  const limits = new LimitStore({ slowDownMax: 2, slowDownWindowMs: 60_000 });
  const app = buildInternalApp({ limits, token: TOKEN, bootId: BOOT });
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
      boot_id: BOOT,
      action_id: "act-1",
      state: "active",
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
    expect(again.json()).toMatchObject({
      applied: false,
      state: "active",
      limit: { action_id: "act-1" },
    });
    const list = await app.inject({ method: "GET", url: "/internal/limits", headers: auth });
    expect(list.json<{ boot_id: string; limits: unknown[] }>()).toMatchObject({
      boot_id: BOOT,
      limits: [{ action_id: "act-1" }],
    });
  });

  it("reports an action's state by its ID", async () => {
    const { app } = setup();
    const byAction = async (id: string) =>
      (
        await app.inject({
          method: "GET",
          url: `/internal/limits/by-action/${id}`,
          headers: auth,
        })
      ).json<Record<string, unknown>>();
    expect(await byAction("act-7")).toEqual({
      boot_id: BOOT,
      action_id: "act-7",
      state: "unknown",
      applied: false,
      limit: null,
    });
    await app.inject({
      method: "PUT",
      url: "/internal/limits/v-7",
      headers: auth,
      payload: { action_id: "act-7", kind: "slow_down", expires_at: future() },
    });
    expect(await byAction("act-7")).toMatchObject({
      state: "active",
      limit: { visitor_id: "v-7", action_id: "act-7" },
    });
    const bad = await app.inject({
      method: "GET",
      url: `/internal/limits/by-action/${encodeURIComponent("bad id")}`,
      headers: auth,
    });
    expect(bad.statusCode).toBe(400);
  });

  it("answers a replay of an expired action with 200 and state expired, not 400", async () => {
    const { app } = setup();
    const replay = await app.inject({
      method: "PUT",
      url: "/internal/limits/v-8",
      headers: auth,
      payload: { action_id: "act-8", kind: "slow_down", expires_at: future(-1000) },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({
      boot_id: BOOT,
      action_id: "act-8",
      state: "expired",
      applied: false,
      limit: null,
    });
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
    expect(removed.json()).toEqual({ boot_id: BOOT, removed: true });
    const again = await app.inject({
      method: "PUT",
      url: "/internal/limits/v-1",
      headers: auth,
      payload,
    });
    expect(again.json()).toEqual({
      boot_id: BOOT,
      action_id: "act-1",
      state: "removed",
      applied: false,
      limit: null,
    });
    const gone = await app.inject({ method: "DELETE", url: "/internal/limits/v-1", headers: auth });
    expect(gone.json()).toEqual({ boot_id: BOOT, removed: false });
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

    const tooLong = await app.inject({
      method: "PUT",
      url: "/internal/limits/v-3",
      headers: auth,
      payload: { action_id: "act-3", kind: "trap", expires_at: future(25 * 60 * 60 * 1000) },
    });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json()).toMatchObject({
      error: "invalid_request",
      reason: expect.stringMatching(/24 hours/) as unknown,
    });

    const unknownKey = await app.inject({
      method: "PUT",
      url: "/internal/limits/v-3",
      headers: auth,
      payload: { action_id: "act-6", kind: "trap", expires_at: future(), sneaky_key: 1 },
    });
    expect(unknownKey.statusCode).toBe(400);
    expect(unknownKey.body).not.toContain("sneaky_key");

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
