import { Agent, createServer, request as httpRequest, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server } from "node:net";
import { Readable } from "node:stream";
import type { RequestLogLine } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildShopApp } from "./app.js";
import { LimitStore } from "./limits.js";
import type { UnsequencedLine } from "./request-log.js";
import { PerKeySlots, SizeCapError, TrapProxy, readCapped } from "./trap-proxy.js";
import { UserStore } from "./users.js";

const BOOT = "0123456789abcdef";
const future = () => new Date(Date.now() + 60_000).toISOString();

const cleanups: (() => Promise<unknown> | undefined)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function closeServer(server: Server | ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

async function setup(trap?: TrapProxy, slowDownMax = 100) {
  const lines: RequestLogLine[] = [];
  const limits = new LimitStore({ slowDownMax, slowDownWindowMs: 60_000 });
  const app = buildShopApp({
    limits,
    bootId: BOOT,
    users: await UserStore.create(),
    uploadMaxBytes: 64 * 1024,
    trap,
    requestLog: {
      write: (line: UnsequencedLine) => {
        const full = { ...line, boot_id: BOOT, seq: lines.length };
        lines.push(full);
        return full;
      },
    },
  });
  cleanups.push(() => app.close());
  if (trap !== undefined)
    cleanups.push(() => {
      trap.close();
      return undefined;
    });
  return { app, lines, limits };
}

const proxy = (url: string, overrides: Partial<ConstructorParameters<typeof TrapProxy>[0]> = {}) =>
  new TrapProxy({
    url,
    timeoutMs: 2_000,
    maxBodyBytes: 1024,
    maxResponseBytes: 4096,
    ...overrides,
  });

/**
 * A raw TCP stand-in for the trap that parses HTTP/1.1 itself (request line, headers, a body of
 * Content-Length bytes), so it counts requests exactly as a real server on the wire would.
 */
async function rawTrap() {
  const requests: { line: string; headers: string[]; body: string }[] = [];
  const server = createNetServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const [line = "", ...headers] = buffer.subarray(0, end).toString("latin1").split("\r\n");
        const lengthHeader = headers.find((h) => /^content-length:/i.test(h));
        const length = Number(lengthHeader?.split(":")[1] ?? 0);
        if (buffer.length < end + 4 + length) return;
        const body = buffer.subarray(end + 4, end + 4 + length).toString("latin1");
        buffer = buffer.subarray(end + 4 + length);
        requests.push({ line, headers, body });
        socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 2\r\n\r\nok");
      }
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => closeServer(server));
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, requests };
}

/** A trap that holds every request until `release()` is called. */
async function heldTrap() {
  const held: ServerResponse[] = [];
  const server = createServer((req, res) => {
    req.resume();
    held.push(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const release = () => {
    for (const res of held.splice(0)) res.writeHead(200, { connection: "close" }).end("held");
  };
  cleanups.push(() => {
    release();
    server.closeAllConnections();
    return closeServer(server);
  });
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    held,
    release,
  };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}

describe("trap proxy framing", () => {
  it("sends a GET body with a Content-Length, so it can't be read as a second request", async () => {
    const trap = await rawTrap();
    const { app, limits } = await setup(proxy(trap.url));
    limits.apply("v-bad", { action_id: "t1", kind: "trap", expires_at: future() });
    const smuggled = "GET /smuggled HTTP/1.1\r\nHost: trap\r\n\r\n";
    for (const method of ["GET", "DELETE", "OPTIONS"] as const) {
      // A streamed body arrives without a Content-Length (as a chunked one would).
      const response = await app.inject({
        method,
        url: "/x",
        headers: { "x-visitor-id": "v-bad", "content-type": "text/plain" },
        payload: Readable.from([Buffer.from(smuggled)]),
      });
      expect(response.statusCode).toBe(200);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(trap.requests.map((r) => r.line)).toEqual([
      "GET /x HTTP/1.1",
      "DELETE /x HTTP/1.1",
      "OPTIONS /x HTTP/1.1",
    ]);
    expect(trap.requests.every((r) => r.body === smuggled)).toBe(true);
    // One connection per exchange: never kept alive, never chunked.
    for (const r of trap.requests) {
      expect(r.headers).toContain("Connection: close");
      expect(r.headers.some((h) => /^transfer-encoding:/i.test(h))).toBe(false);
    }
  });

  it("buffers a body up to its cap and fails past it", async () => {
    expect(
      (await readCapped(Readable.from([Buffer.from("ab"), Buffer.from("c")]), 3)).toString(),
    ).toBe("abc");
    await expect(readCapped(Readable.from([Buffer.from("abcd")]), 3)).rejects.toBeInstanceOf(
      SizeCapError,
    );
  });
});

describe("trap proxy caps", () => {
  it("answers 503 past the per-visitor and the overall in-flight caps, then frees the slots", async () => {
    const trap = await heldTrap();
    const trapProxy = proxy(trap.url, { maxInFlight: 2, maxInFlightPerVisitor: 1 });
    const { app, limits } = await setup(trapProxy);
    for (const visitor of ["v-1", "v-2", "v-3"])
      limits.apply(visitor, { action_id: `t-${visitor}`, kind: "trap", expires_at: future() });
    const get = (visitor: string) =>
      app.inject({ method: "GET", url: "/x", headers: { "x-visitor-id": visitor } });

    const first = get("v-1");
    await waitFor(() => trap.held.length === 1);
    const sameVisitor = await get("v-1");
    expect(sameVisitor.statusCode).toBe(503);
    expect(sameVisitor.json()).toEqual({ error: "server_busy" });
    const second = get("v-2");
    await waitFor(() => trap.held.length === 2);
    expect(trapProxy.inFlight).toBe(2);
    expect((await get("v-3")).statusCode).toBe(503);

    trap.release();
    expect((await first).body).toBe("held");
    expect((await second).body).toBe("held");
    await waitFor(() => trapProxy.inFlight === 0);
    const again = get("v-3");
    await waitFor(() => trap.held.length === 1);
    trap.release();
    expect((await again).statusCode).toBe(200);
  });

  it("rate-limits a trapped visitor with the slow_down window", async () => {
    const trap = await rawTrap();
    const { app, limits } = await setup(proxy(trap.url), 2);
    limits.apply("v-bad", { action_id: "t1", kind: "trap", expires_at: future() });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1)
      statuses.push(
        (await app.inject({ method: "GET", url: "/x", headers: { "x-visitor-id": "v-bad" } }))
          .statusCode,
      );
    expect(statuses).toEqual([200, 200, 429]);
    expect(trap.requests).toHaveLength(2);
  });

  it("treats a trap as slow_down when no trap app is configured", async () => {
    const { app, limits, lines } = await setup(undefined, 2);
    limits.apply("v-bad", { action_id: "t1", kind: "trap", expires_at: future() });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1)
      statuses.push(
        (await app.inject({ method: "GET", url: "/shops", headers: { "x-visitor-id": "v-bad" } }))
          .statusCode,
      );
    expect(statuses).toEqual([200, 200, 429]);
    expect(lines.map((l) => l.outcome)).toEqual(["ok", "ok", "limited"]);
  });

  it("counts slots per key and releases each at most once", () => {
    const slots = new PerKeySlots(1);
    const release = slots.tryAcquire("a");
    expect(slots.tryAcquire("a")).toBeUndefined();
    expect(slots.tryAcquire("b")).toBeDefined();
    release?.();
    release?.();
    expect(slots.inUse("a")).toBe(0);
    expect(slots.inUse("b")).toBe(1);
  });
});

describe("trap proxy visitor id", () => {
  it("forwards the visitor id the shop resolved, never the raw X-Visitor-Id header", async () => {
    const trap = await rawTrap();
    const { app, limits, lines } = await setup(proxy(trap.url));
    const url = await app.listen({ port: 0, host: "127.0.0.1" });
    // One kept-alive connection, so both requests get the same per-connection visitor id.
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    cleanups.push(() => {
      agent.destroy();
      return undefined;
    });
    const get = () =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest(`${url}/shops`, { agent, headers: { "x-visitor-id": "bad id!" } });
        req.on("response", (res) => {
          res.resume();
          res.on("end", () => {
            resolve(res.statusCode ?? 0);
          });
        });
        req.on("error", reject);
        req.end();
      });

    expect(await get()).toBe(200);
    const resolved = lines[0]?.visitor_id ?? "";
    expect(resolved).toMatch(/^invalid-01234567-/);
    limits.apply(resolved, { action_id: "t1", kind: "trap", expires_at: future() });
    expect(await get()).toBe(200);
    expect(trap.requests).toHaveLength(1);
    const sent = trap.requests[0]?.headers.filter((h) => /^x-visitor-id:/i.test(h));
    expect(sent).toEqual([`x-visitor-id: ${resolved}`]);
  });
});
