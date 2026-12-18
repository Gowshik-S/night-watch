import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeOnSignals,
  healthStatus,
  isMainModule,
  listeningPort,
  readPort,
  runIfMain,
  runService,
  startHealthServer,
} from "./index.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (server.listening)
            server.close(() => {
              resolve();
            });
          else resolve();
        }),
    ),
  );
});

async function start(service: string): Promise<string> {
  const server = await startHealthServer(service, 0, "127.0.0.1");
  servers.push(server);
  return `http://127.0.0.1:${String(listeningPort(server))}`;
}

describe("health server", () => {
  it("answers GET /health with the service name", async () => {
    const base = await start("demo");
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(healthStatus("demo"));
  });

  it("answers 404 for anything else", async () => {
    const base = await start("demo");
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("answers 503 with the problem once the check finds one", async () => {
    const state: { problem?: string } = {};
    const server = await startHealthServer("demo", 0, "127.0.0.1", () => state.problem);
    servers.push(server);
    const url = `http://127.0.0.1:${String(listeningPort(server))}/health`;
    expect((await fetch(url)).status).toBe(200);
    state.problem = "main loop stopped";
    const res = await fetch(url);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      service: "demo",
      status: "failing",
      problem: "main loop stopped",
    });
  });

  it("rejects when the port is already taken", async () => {
    const base = await start("first");
    const port = Number(new URL(base).port);
    await expect(startHealthServer("second", port, "127.0.0.1")).rejects.toThrow(/EADDRINUSE/);
  });

  it("closes on a signal and then stops listening for it", async () => {
    const server = await startHealthServer("demo", 0, "127.0.0.1");
    const before = process.listenerCount("SIGUSR2");
    closeOnSignals(server, ["SIGUSR2"]);
    expect(process.listenerCount("SIGUSR2")).toBe(before + 1);
    const closed = new Promise<void>((resolve) => server.once("close", resolve));
    process.emit("SIGUSR2", "SIGUSR2");
    await closed;
    expect(server.listening).toBe(false);
    expect(process.listenerCount("SIGUSR2")).toBe(before);
  });
});

describe("readPort", () => {
  it("falls back when PORT is missing or blank", () => {
    expect(readPort({}, 3000)).toBe(3000);
    expect(readPort({ PORT: " " }, 3000)).toBe(3000);
  });

  it("reads a valid PORT", () => {
    expect(readPort({ PORT: "8080" }, 3000)).toBe(8080);
  });

  it.each(["abc", "-1", "65536", "80.5"])("rejects %s", (value) => {
    expect(() => readPort({ PORT: value }, 3000)).toThrow(/PORT must be an integer/);
  });
});

describe("service helpers", () => {
  it("knows whether a module is the entry script", () => {
    expect(isMainModule("file:///app/main.js", "/app/main.js")).toBe(true);
    expect(isMainModule("file:///app/main.js", "/app/other.js")).toBe(false);
    expect(isMainModule("file:///app/main.js", undefined)).toBe(false);
    expect(isMainModule("node:test", "/app/main.js")).toBe(false);
  });

  it("knows the entry script when it was started through a symlinked folder", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "nw-main-")));
    try {
      mkdirSync(join(dir, "real", "dist"), { recursive: true });
      writeFileSync(join(dir, "real", "dist", "main.js"), "");
      writeFileSync(join(dir, "real", "dist", "other.js"), "");
      symlinkSync(join(dir, "real"), join(dir, "link"));
      // Node names the module by its real path; argv[1] keeps the symlinked one.
      const moduleUrl = pathToFileURL(join(dir, "real", "dist", "main.js")).href;
      expect(isMainModule(moduleUrl, join(dir, "link", "dist", "main.js"))).toBe(true);
      expect(isMainModule(moduleUrl, join(dir, "link", "dist", "other.js"))).toBe(false);
      expect(isMainModule(moduleUrl, join(dir, "link", "dist", "missing.js"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs only when the module is the entry script", async () => {
    let runs = 0;
    const run = (): Promise<void> => {
      runs += 1;
      return Promise.resolve();
    };
    await runIfMain("file:///app/main.js", run, "/app/other.js");
    expect(runs).toBe(0);
    await runIfMain("file:///app/main.js", run, "/app/main.js");
    expect(runs).toBe(1);
  });

  it("starts a service on PORT", async () => {
    const server = await runService("demo", 3000, { PORT: "0" });
    servers.push(server);
    const res = await fetch(`http://127.0.0.1:${String(listeningPort(server))}/health`);
    expect(await res.json()).toEqual(healthStatus("demo"));
  });
});
