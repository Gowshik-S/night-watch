import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DECOYS,
  decoyKeyId,
  decoyKeyStateSchema,
  findDecoyKeys,
  newDecoyKey,
  type RequestLogLine,
} from "@night-watch/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildShopApp } from "./app.js";
import { DecoyKeyStore, bodyCarrier, decoyLogFields, keyCarriers } from "./decoy-keys.js";
import { decoyPage } from "./decoy-routes.js";
import { buildInternalApp } from "./internal.js";
import { LimitStore } from "./limits.js";
import type { UnsequencedLine } from "./request-log.js";
import { TrapProxy, byteCap, filterHeaders } from "./trap-proxy.js";
import { UserStore } from "./users.js";

const BOOT = "0123456789abcdef";
/** A fake token built at run time; tests never use real secrets. */
const TOKEN = ["internal", "decoy", "test", "token", "0123456789"].join("-");
const auth = { authorization: `Bearer ${TOKEN}` };
const future = () => new Date(Date.now() + 60_000).toISOString();

const apps: FastifyInstance[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise((resolve) => {
          s.close(resolve);
        }),
    ),
  );
});

async function setup(trap?: TrapProxy) {
  const lines: RequestLogLine[] = [];
  const limits = new LimitStore({ slowDownMax: 2, slowDownWindowMs: 60_000 });
  const keys = new DecoyKeyStore();
  const app = buildShopApp({
    limits,
    bootId: BOOT,
    users: await UserStore.create(),
    uploadMaxBytes: 64 * 1024,
    decoyKeys: keys,
    trap,
    requestLog: {
      write: (line: UnsequencedLine) => {
        const full = { ...line, boot_id: BOOT, seq: lines.length };
        lines.push(full);
        return full;
      },
    },
  });
  apps.push(app);
  return { app, lines, limits, keys };
}

describe("decoy pages", () => {
  it("logs every decoy hit with its name, and no normal path as a decoy", async () => {
    const { app, lines } = await setup();
    for (const decoy of DECOYS) {
      const response = await app.inject({ method: "GET", url: `${decoy.path}?probe=1` });
      expect(response.statusCode).toBe(200);
    }
    for (const url of ["/shops", "/health", "/nope", "/.env.bak", "/.github"])
      await app.inject({ method: "GET", url, headers: { "x-visitor-id": "v-normal" } });
    // Scanners vary the spelling or ask for files inside a decoy: those are decoy hits too.
    for (const url of ["/wp-admin/x", "/WP-ADMIN/", "//.git/HEAD"])
      await app.inject({ method: "GET", url, headers: { "x-visitor-id": "v-scan" } });
    const decoyLines = lines.filter((l) => l.decoy === true && l.visitor_id !== "v-scan");
    expect(decoyLines.map((l) => l.decoy_name)).toEqual(DECOYS.map((d) => d.name));
    expect(
      lines.filter((l) => l.visitor_id === "v-normal").every((l) => l.decoy === undefined),
    ).toBe(true);
    expect(lines.filter((l) => l.visitor_id === "v-scan").map((l) => l.decoy_name)).toEqual([
      "wp-admin",
      "wp-admin",
      "git-config",
    ]);
  });

  it("serves the current fake key only in the fake config files", async () => {
    const { app, keys } = await setup();
    const env = await app.inject({ method: "GET", url: "/.env" });
    expect(findDecoyKeys(env.body)).toEqual([keys.key]);
    const json = await app.inject({ method: "GET", url: "/config.json" });
    expect(json.json()).toMatchObject({ api_key: keys.key });
    for (const decoy of DECOYS.filter((d) => d.kind !== "config"))
      expect(findDecoyKeys(decoyPage(decoy, keys.key).body)).toEqual([]);
  });
});

describe("decoy key use", () => {
  it("logs a current or retired key in a header, the query or a JSON body", async () => {
    const { app, lines, keys } = await setup();
    const first = keys.key;
    await app.inject({
      method: "GET",
      url: "/shops",
      headers: { authorization: `Bearer ${first}` },
    });
    await app.inject({ method: "GET", url: `/shops?api_key=${first}` });
    await app.inject({ method: "POST", url: "/orders", payload: { shop_id: "x", api_key: first } });
    expect(keys.apply({ action_id: "rot-1", key: newDecoyKey(), retired: [] })).toBe("applied");
    await app.inject({ method: "GET", url: "/shops", headers: { "x-api-key": first } });
    await app.inject({ method: "GET", url: `/shops?k=${newDecoyKey()}` });
    await app.inject({ method: "GET", url: "/shops" });
    expect(lines.map((l) => l.decoy_key_id ?? null)).toEqual([
      decoyKeyId(first),
      decoyKeyId(first),
      decoyKeyId(first),
      decoyKeyId(first),
      null,
      null,
    ]);
    expect(lines.slice(0, 4).every((l) => l.decoy_key_used === true)).toBe(true);
  });

  it("finds keys only where they can arrive, and skips binary bodies", () => {
    expect(keyCarriers({ authorization: ["a", "b"] }, "/x?q=1")).toEqual(["a b", "q=1"]);
    expect(keyCarriers({}, "/x")).toEqual([]);
    expect(bodyCarrier("text")).toBe("text");
    expect(bodyCarrier(Buffer.from("x"))).toBeUndefined();
    expect(bodyCarrier(null)).toBeUndefined();
    expect(decoyLogFields("/shops", undefined, false)).toEqual({});
    expect(decoyLogFields("/.env", "0123456789ab", true)).toEqual({
      decoy: true,
      decoy_name: "env",
      decoy_key_used: true,
      decoy_key_id: "0123456789ab",
      trapped: true,
    });
  });

  it("rotates idempotently and keeps a bounded list of retired keys", () => {
    const keys = new DecoyKeyStore();
    const old = keys.key;
    const next = newDecoyKey();
    expect(keys.apply({ action_id: "a", key: next, retired: [] })).toBe("applied");
    expect(keys.apply({ action_id: "a", key: next, retired: [] })).toBe("unchanged");
    expect(keys.apply({ action_id: "a", key: newDecoyKey(), retired: [] })).toBe("conflict");
    expect(keys.match([`x ${old}`])).toBe(decoyKeyId(old));
    expect(keys.apply({ action_id: "b", key: next, retired: [] })).toBe("unchanged");
    const many = Array.from({ length: 100 }, () => newDecoyKey());
    keys.apply({ action_id: "c", key: newDecoyKey(), retired: many });
    expect(keys.state(BOOT, false).retired).toBe(100);
    expect(keys.match([undefined, "", old])).toBeUndefined();
    expect(() => new DecoyKeyStore("not-a-key")).toThrow();
  });
});

describe("internal decoy-key API", () => {
  it("needs the token, sets the key once, and refuses a reused action_id", async () => {
    const keys = new DecoyKeyStore();
    const app = buildInternalApp({
      limits: new LimitStore({ slowDownMax: 1, slowDownWindowMs: 1000 }),
      token: TOKEN,
      bootId: BOOT,
      decoyKeys: keys,
    });
    apps.push(app);
    expect((await app.inject({ method: "GET", url: "/internal/decoy-key" })).statusCode).toBe(401);
    const key = newDecoyKey();
    const body = { action_id: "rot-1", key, retired: [] };
    const put = await app.inject({
      method: "PUT",
      url: "/internal/decoy-key",
      headers: auth,
      payload: body,
    });
    expect(put.statusCode).toBe(201);
    expect(decoyKeyStateSchema.parse(put.json())).toMatchObject({
      key_id: decoyKeyId(key),
      action_id: "rot-1",
      retired: 1,
      applied: true,
    });
    const again = await app.inject({
      method: "PUT",
      url: "/internal/decoy-key",
      headers: auth,
      payload: body,
    });
    expect(again.statusCode).toBe(200);
    expect(keys.key).toBe(key);
    const conflict = await app.inject({
      method: "PUT",
      url: "/internal/decoy-key",
      headers: auth,
      payload: { ...body, key: newDecoyKey() },
    });
    expect(conflict.statusCode).toBe(409);
    const bad = await app.inject({
      method: "PUT",
      url: "/internal/decoy-key",
      headers: auth,
      payload: { action_id: "rot-2", key: "real-looking-key", retired: [] },
    });
    expect(bad.statusCode).toBe(400);
    const get = await app.inject({ method: "GET", url: "/internal/decoy-key", headers: auth });
    expect(get.json()).toMatchObject({ key_id: decoyKeyId(key), applied: false });
  });
});

/** A stand-in trap app: records what it received and answers with `body`. */
async function fakeTrap(body: string | Buffer = "trap page") {
  const seen: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      res.writeHead(200, {
        "content-type": "text/plain",
        connection: "close",
        "set-cookie": "a=b",
        "keep-alive": "timeout=5",
      });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, seen };
}

const proxy = (url: string, overrides: Partial<ConstructorParameters<typeof TrapProxy>[0]> = {}) =>
  new TrapProxy({
    url,
    timeoutMs: 2_000,
    maxBodyBytes: 1024,
    maxResponseBytes: 4096,
    internalToken: TOKEN,
    ...overrides,
  });

describe("trap routing", () => {
  it("sends a trapped visitor's requests to the trap, and only theirs", async () => {
    const trap = await fakeTrap();
    const { app, limits, lines } = await setup(proxy(trap.url));
    limits.apply("v-bad", { action_id: "trap-1", kind: "trap", expires_at: future() });
    const trapped = await app.inject({
      method: "POST",
      url: "/admin/login?x=1",
      headers: {
        "x-visitor-id": "v-bad",
        "x-internal": TOKEN,
        "proxy-authorization": "Basic abc",
        "content-type": "application/json",
      },
      payload: { username: "admin" },
    });
    expect(trapped.statusCode).toBe(200);
    expect(trapped.body).toBe("trap page");
    expect(trapped.headers["set-cookie"]).toBeUndefined();
    expect(trapped.headers["keep-alive"]).toBeUndefined();
    expect(trap.seen[0]).toMatchObject({ url: "/admin/login?x=1", body: '{"username":"admin"}' });
    expect(trap.seen[0]?.headers["x-internal"]).toBeUndefined();
    expect(trap.seen[0]?.headers["proxy-authorization"]).toBeUndefined();
    expect(trap.seen[0]?.headers["x-visitor-id"]).toBe("v-bad");
    const normal = await app.inject({
      method: "GET",
      url: "/shops",
      headers: { "x-visitor-id": "v-ok" },
    });
    expect(normal.statusCode).toBe(200);
    expect(trap.seen).toHaveLength(1);
    expect(lines.map((l) => [l.visitor_id, l.trapped ?? false])).toEqual([
      ["v-bad", true],
      ["v-ok", false],
    ]);
  });

  it("caps sizes and looks like a busy server when the trap fails", async () => {
    const big = await fakeTrap(Buffer.alloc(10_000, 0x41));
    const { app, limits } = await setup(proxy(big.url));
    limits.apply("v-bad", { action_id: "trap-2", kind: "trap", expires_at: future() });
    const headers = { "x-visitor-id": "v-bad" };
    const capped = await app.inject({ method: "GET", url: "/x", headers });
    expect(capped.statusCode).toBe(503);
    expect(capped.json()).toEqual({ error: "server_busy" });
    const tooBig = await app.inject({
      method: "POST",
      url: "/x",
      headers: { ...headers, "content-type": "text/plain" },
      payload: "y".repeat(5_000),
    });
    expect(tooBig.statusCode).toBe(413);

    const down = await setup(proxy("http://127.0.0.1:9"));
    down.limits.apply("v-bad", { action_id: "trap-3", kind: "trap", expires_at: future() });
    const failed = await down.app.inject({ method: "GET", url: "/x", headers });
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: "server_busy" });
  });

  it("drops hop-by-hop headers, those Connection names, and any carrying the token", () => {
    expect(
      filterHeaders(
        {
          connection: "close, x-hop",
          "x-hop": "1",
          te: "trailers",
          host: "shop",
          accept: "*/*",
          "x-leak": `token ${TOKEN}`,
          list: ["a", "b"],
        },
        ["host"],
        TOKEN,
      ),
    ).toEqual({ accept: "*/*", list: ["a", "b"] });
  });

  it("fails a stream that passes its byte cap", async () => {
    const cap = byteCap(3);
    const errors: Error[] = [];
    cap.on("error", (e) => errors.push(e));
    cap.on("data", () => undefined);
    cap.write(Buffer.from("ab"));
    cap.write(Buffer.from("cd"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(errors[0]?.message).toBe("size cap exceeded");
  });
});
