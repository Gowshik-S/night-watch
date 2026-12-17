import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRequestLogLine } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PORT, REQUEST_LOG_FILE, SERVICE_NAME, readConfig, startShop } from "./index.js";
import { start } from "./main.js";
import { closeOnSignals } from "./server.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nw-shop-"));
  dirs.push(dir);
  return dir;
}

const TOKEN = ["server", "test", "token", "0123456789"].join("-");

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
    const res = await fetch(`${shop.publicUrl}/health`, { headers: { "x-visitor-id": "v-1" } });
    expect(await res.json()).toEqual({ status: "ok" });
    await shop.close();
    await shop.close();
    const lines = readFileSync(join(dir, REQUEST_LOG_FILE), "utf8")
      .trim()
      .split("\n")
      .map(parseRequestLogLine);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ visitor_id: "v-1", path: "/health", status: 200 });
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

  it("starts from the environment and stops on a signal", async () => {
    const shop = await start(env(tempDir()), false);
    const res = await fetch(`${shop.publicUrl}/shops`);
    expect(res.status).toBe(200);
    await shop.close();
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
