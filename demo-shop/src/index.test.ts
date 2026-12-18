import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { BOOT_ID_PATTERN, parseRequestLogLine, sortSegments } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PORT, SERVICE_NAME, newBootId, readConfig, startShop } from "./index.js";
import { start } from "./main.js";
import { closeOnSignals } from "./server.js";

/** Every request-log line in the folder, in write order. */
function logLines(dir: string) {
  return sortSegments(readdirSync(dir)).flatMap((segment) =>
    readFileSync(join(dir, segment.name), "utf8")
      .split("\n")
      .filter(Boolean)
      .map(parseRequestLogLine),
  );
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nw-shop-"));
  dirs.push(dir);
  return dir;
}

const TOKEN = ["server", "test", "token", "0123456789", "abcdefghij"].join("-");

function env(logDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { PORT: "0", HOST: "127.0.0.1", NW_INTERNAL_PORT: "0", NW_LOG_DIR: logDir, ...extra };
}

describe("demo shop server", () => {
  it("names itself", () => {
    expect(SERVICE_NAME).toBe("demo-shop");
    expect(DEFAULT_PORT).toBe(3000);
  });

  it("serves the public API and writes the request log, flushed on close", async () => {
    const dir = tempDir();
    const shop = await startShop(readConfig(env(dir)));
    expect(shop.internalUrl).toBeUndefined();
    expect(shop.bootId).toMatch(BOOT_ID_PATTERN);
    // The health check from this machine is answered but not logged.
    const health = await fetch(`${shop.publicUrl}/health`, { headers: { "x-visitor-id": "v-1" } });
    expect(await health.json()).toEqual({
      status: "ok",
      boot_id: shop.bootId,
      log: expect.objectContaining({ ok: true, lines_written: 0, lines_dropped: 0 }) as unknown,
    });
    const res = await fetch(`${shop.publicUrl}/shops`, { headers: { "x-visitor-id": "v-1" } });
    expect(res.status).toBe(200);
    await shop.close();
    await shop.close();
    const lines = logLines(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      boot_id: shop.bootId,
      seq: 0,
      visitor_id: "v-1",
      path: "/shops",
      status: 200,
    });
  });

  it("keeps (boot_id, seq) unique across a restart that appends to the same folder", async () => {
    const dir = tempDir();
    const first = await startShop(readConfig(env(dir)));
    await fetch(`${first.publicUrl}/shops`);
    await fetch(`${first.publicUrl}/shops`);
    await first.close();
    const second = await startShop(readConfig(env(dir)));
    await fetch(`${second.publicUrl}/shops`);
    await second.close();
    expect(second.bootId).not.toBe(first.bootId);
    const lines = logLines(dir);
    expect(lines.map((l) => [l.boot_id, l.seq])).toEqual([
      [first.bootId, 0],
      [first.bootId, 1],
      [second.bootId, 0],
    ]);
    expect(new Set(lines.map((l) => `${l.boot_id}:${String(l.seq)}`)).size).toBe(3);
    expect(sortSegments(readdirSync(dir)).map((s) => s.bootId)).toEqual([
      first.bootId,
      second.bootId,
    ]);
  });

  it("reports a degraded request log in /health and keeps serving", async () => {
    const dir = tempDir();
    const shop = await startShop(readConfig(env(dir)), {
      logFs: {
        open: () => {
          throw Object.assign(new Error("read-only"), { code: "EROFS" });
        },
        write: () => 0,
        fsync: () => undefined,
        close: () => undefined,
      },
    });
    try {
      expect((await fetch(`${shop.publicUrl}/shops`)).status).toBe(200);
      const health = await fetch(`${shop.publicUrl}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({
        status: "degraded",
        log: { ok: false, last_error: "EROFS", lines_dropped: 1 },
      });
    } finally {
      await shop.close();
    }
  });

  it("runs the internal API on its own port, sharing limits with the shop", async () => {
    const shop = await startShop(readConfig(env(tempDir(), { NW_INTERNAL_TOKEN: TOKEN })));
    try {
      expect(shop.internalUrl).toBeDefined();
      expect(shop.internalUrl).not.toBe(shop.publicUrl);
      const internalOnShop = await fetch(`${shop.publicUrl}/internal/limits`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(internalOnShop.status).toBe(404);
      const list = await fetch(`${String(shop.internalUrl)}/internal/limits`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(await list.json()).toEqual({ boot_id: shop.bootId, limits: [] });
      const put = await fetch(`${String(shop.internalUrl)}/internal/limits/v-2`, {
        method: "PUT",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          action_id: "act-1",
          kind: "slow_down",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        }),
      });
      expect(put.status).toBe(201);
      expect(shop.limits.get("v-2")?.action_id).toBe("act-1");
    } finally {
      await shop.close();
    }
  });

  it("cleans up when a port is taken", async () => {
    const first = await startShop(readConfig(env(tempDir())));
    try {
      const port = new URL(first.publicUrl).port;
      await expect(startShop(readConfig(env(tempDir(), { PORT: port })))).rejects.toThrow(
        /EADDRINUSE/,
      );
    } finally {
      await first.close();
    }
  });

  it("keeps the internal API off with a placeholder token", async () => {
    const shop = await startShop(
      readConfig(
        env(tempDir(), { NW_INTERNAL_TOKEN: "replace-with-a-long-random-string-0123456789" }),
      ),
    );
    try {
      expect(shop.internalUrl).toBeUndefined();
    } finally {
      await shop.close();
    }
  });

  it("starts from the environment and stops when the signal really arrives", async () => {
    const before = process.listenerCount("SIGUSR2");
    const shop = await start(env(tempDir()), false, ["SIGUSR2"]);
    expect(process.listenerCount("SIGUSR2")).toBe(before + 1);
    const res = await fetch(`${shop.publicUrl}/shops`);
    expect(res.status).toBe(200);
    process.kill(process.pid, "SIGUSR2");
    // The handler runs on a later turn of the event loop; wait until the listener is gone.
    for (let i = 0; i < 100 && process.listenerCount("SIGUSR2") > before; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(process.listenerCount("SIGUSR2")).toBe(before);
    // close() returns the shutdown the signal already started; afterwards the port is closed.
    await shop.close();
    await expect(fetch(`${shop.publicUrl}/shops`)).rejects.toThrow();
  });

  it("closes idle and stuck connections after the shutdown grace", async () => {
    const shop = await startShop(readConfig(env(tempDir(), { NW_SHUTDOWN_GRACE_MS: "100" })));
    const { port } = new URL(shop.publicUrl);
    const open = (text: string) =>
      new Promise<Socket>((resolve) => {
        const socket = connect(Number(port), "127.0.0.1", () => {
          socket.write(text);
          resolve(socket);
        });
        socket.on("data", () => undefined);
        socket.on("error", () => undefined);
      });
    const closed = (socket: Socket) =>
      new Promise<void>((resolve) => {
        if (socket.closed) resolve();
        else
          socket.on("close", () => {
            resolve();
          });
      });
    // A kept-alive connection, and a request whose body never finishes arriving.
    const idle = await open("GET /shops HTTP/1.1\r\nHost: shop\r\n\r\n");
    const stuck = await open(
      "POST /orders HTTP/1.1\r\nHost: shop\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const started = Date.now();
    await shop.close();
    expect(Date.now() - started).toBeLessThan(2_000);
    await Promise.all([closed(idle), closed(stuck)]);
  });

  it("makes random boot IDs", () => {
    expect(newBootId()).toMatch(BOOT_ID_PATTERN);
    expect(newBootId()).not.toBe(newBootId());
  });
});

describe("closeOnSignals", () => {
  it("calls stop once on the first signal and removes its listeners", async () => {
    let stops = 0;
    const before = process.listenerCount("SIGUSR2");
    closeOnSignals(() => {
      stops += 1;
      return Promise.resolve();
    }, ["SIGUSR2"]);
    expect(process.listenerCount("SIGUSR2")).toBe(before + 1);
    process.emit("SIGUSR2", "SIGUSR2");
    await Promise.resolve();
    expect(stops).toBe(1);
    expect(process.listenerCount("SIGUSR2")).toBe(before);
  });

  it("can be removed without stopping", () => {
    const before = process.listenerCount("SIGUSR2");
    const remove = closeOnSignals(() => Promise.resolve(), ["SIGUSR2"]);
    remove();
    expect(process.listenerCount("SIGUSR2")).toBe(before);
  });
});
