import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRequestLogLine, type RequestLogLine } from "@night-watch/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The test reaches into the demo shop's sources so both run in one process; the traffic
// package itself never depends on the demo shop.
import {
  REQUEST_LOG_FILE,
  readConfig,
  startShop,
  type RunningShop,
} from "../../demo-shop/src/index.js";
import type { TrafficOptions } from "./options.js";
import { runTraffic } from "./run.js";

let dir: string;
let shop: RunningShop;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "nw-integration-"));
  shop = await startShop(readConfig({ PORT: "0", HOST: "127.0.0.1", NW_LOG_DIR: dir }), {
    workCost: { msPerKib: 0.01, maxMs: 20 },
  });
});

afterAll(async () => {
  await shop.close();
  rmSync(dir, { recursive: true, force: true });
});

function options(
  pattern: TrafficOptions["pattern"],
  durationMs: number,
  seed: number,
): TrafficOptions {
  return {
    target: new URL(shop.publicUrl),
    pattern,
    schedule: false,
    intensity: 1,
    durationMs,
    seed,
    maxRps: 200,
    maxRequests: 500,
    concurrency: 20,
    logDir: dir,
  };
}

function logLines(): RequestLogLine[] {
  return readFileSync(join(dir, REQUEST_LOG_FILE), "utf8")
    .trim()
    .split("\n")
    .map(parseRequestLogLine);
}

describe("demo shop + traffic generator", () => {
  it("shows a student rush and a bot flood differently in the request log", async () => {
    const [rush] = await runTraffic(options("student-rush", 3_000, 21));
    const [flood] = await runTraffic(options("bot-flood", 3_000, 22));
    expect(rush?.stopped).toBe("completed");
    expect(flood?.stopped).toBe("completed");

    const lines = logLines();
    expect(lines.map((l) => l.seq)).toEqual(lines.map((_, i) => i));
    const rushIds = new Set(rush?.truth.visitor_ids);
    const rushLines = lines.filter((l) => rushIds.has(l.visitor_id));
    const floodLines = lines.filter((l) => flood?.truth.visitor_ids.includes(l.visitor_id));

    // Rush: many visitors, one shared address, normal browsing paths, browsers, all succeeding.
    expect(new Set(rushLines.map((l) => l.visitor_id)).size).toBe(6);
    expect(new Set(rushLines.map((l) => l.address))).toEqual(new Set([rush?.truth.address]));
    expect(new Set(rushLines.map((l) => l.path))).toEqual(
      new Set(["/shops", "/auth/register", "/auth/login", "/upload", "/orders"]),
    );
    expect(rushLines.every((l) => l.user_agent_class === "browser" && l.outcome === "ok")).toBe(
      true,
    );
    const uploads = rushLines.filter((l) => l.path === "/upload");
    expect(uploads.every((l) => l.req_bytes > 10_000)).toBe(true);

    // Flood: one visitor hammering one path from a script.
    expect(new Set(floodLines.map((l) => l.visitor_id)).size).toBe(1);
    expect(new Set(floodLines.map((l) => l.path))).toEqual(new Set(["/shops"]));
    expect(floodLines).toHaveLength(150);
    expect(floodLines.every((l) => l.user_agent_class === "script")).toBe(true);
    expect(floodLines.length / 1).toBeGreaterThan(rushLines.length / 6);
  }, 15_000);
});
