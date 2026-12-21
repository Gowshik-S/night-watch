import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRequestLogLine, sortSegments, type RequestLogLine } from "@night-watch/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The test reaches into the demo shop's sources so both run in one process; the traffic
// package itself never depends on the demo shop.
import { readConfig, startShop, type RunningShop } from "../../demo-shop/src/index.js";
import type { TrafficOptions } from "./options.js";
import { runTraffic } from "./run.js";
import type { WaveResult } from "./runner.js";

let logDir: string;
let truthDir: string;
let shop: RunningShop;

beforeAll(async () => {
  logDir = mkdtempSync(join(tmpdir(), "nw-integration-logs-"));
  truthDir = mkdtempSync(join(tmpdir(), "nw-integration-truth-"));
  shop = await startShop(readConfig({ PORT: "0", HOST: "127.0.0.1", NW_LOG_DIR: logDir }), {
    workCost: { msPerKib: 0.01, maxMs: 20 },
  });
});

afterAll(async () => {
  await shop.close();
  rmSync(logDir, { recursive: true, force: true });
  rmSync(truthDir, { recursive: true, force: true });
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
    maxRps: 100,
    maxRequests: 2_000,
    strict: false,
    concurrency: 20,
    truthDir,
    allowRemote: false,
    sshDrill: undefined,
    sshTarget: { host: "127.0.0.1", port: 2222 },
  };
}

function logLines(): RequestLogLine[] {
  return sortSegments(readdirSync(logDir)).flatMap((segment) =>
    readFileSync(join(logDir, segment.name), "utf8")
      .split("\n")
      .filter(Boolean)
      .map(parseRequestLogLine),
  );
}

function linesOf(result: WaveResult | undefined, lines: readonly RequestLogLine[]) {
  const ids = new Set(result?.truth.visitor_ids);
  return lines.filter((l) => ids.has(l.visitor_id));
}

describe("demo shop + traffic generator", () => {
  it("shows a student rush and a bot flood differently in the request log", async () => {
    // Each wave stops at its deadline or when it is done; the checks below hold either way,
    // because they compare the log with what the generator says it really sent. At the deadline
    // no new request starts and requests already in flight finish (they are not cut), so every
    // request the shop logged was also counted by the generator.
    const [rush] = await runTraffic(options("student-rush", 6_000, 21));
    const [flood] = await runTraffic(options("bot-flood", 2_000, 22));
    expect(["completed", "deadline"]).toContain(rush?.stopped);
    expect(["completed", "deadline"]).toContain(flood?.stopped);

    const lines = logLines();
    expect(lines.every((l) => l.boot_id === shop.bootId)).toBe(true);
    expect(lines.map((l) => l.seq)).toEqual(lines.map((_, i) => i));
    const rushLines = linesOf(rush, lines);
    const floodLines = linesOf(flood, lines);

    // Nothing was cut mid-flight or failed, so the counts are exact: every request the generator
    // got an answer for is in the log exactly once, with the same status.
    expect([rush?.cut, rush?.failed, flood?.cut, flood?.failed]).toEqual([0, 0, 0, 0]);
    expect(rushLines).toHaveLength(rush?.sent ?? -1);
    expect(floodLines).toHaveLength(flood?.sent ?? -1);
    const statusCounts = (ls: RequestLogLine[]) =>
      ls.reduce<Record<string, number>>((counts, l) => {
        counts[String(l.status)] = (counts[String(l.status)] ?? 0) + 1;
        return counts;
      }, {});
    expect(statusCounts(rushLines)).toEqual(rush?.statuses);
    expect(statusCounts(floodLines)).toEqual(flood?.statuses);

    // Rush: several visitors behind one shared address, browsers on shop journeys, all succeeding.
    const rushVisitors = new Set(rushLines.map((l) => l.visitor_id));
    expect(rushVisitors.size).toBeGreaterThanOrEqual(3);
    expect(new Set(rushLines.map((l) => l.address))).toEqual(new Set([rush?.truth.address]));
    expect(rushLines.every((l) => l.user_agent_class === "browser" && l.outcome === "ok")).toBe(
      true,
    );
    const rushPaths = new Set(rushLines.map((l) => l.path));
    expect(rushPaths.has("/shops")).toBe(true);
    expect(rushPaths.size).toBeGreaterThanOrEqual(2);
    const uploads = rushLines.filter((l) => l.path === "/upload");
    expect(uploads.every((l) => l.req_bytes > 10_000)).toBe(true);

    // Flood: one visitor, one path, one user-agent class, from an address no rush visitor uses.
    expect(new Set(floodLines.map((l) => l.visitor_id)).size).toBe(1);
    expect(new Set(floodLines.map((l) => l.path))).toEqual(new Set(["/shops"]));
    expect(new Set(floodLines.map((l) => l.user_agent_class)).size).toBe(1);
    expect(flood?.truth.address).not.toBe(rush?.truth.address);

    // The shapes differ by orders of magnitude: the flood visitor alone sends far more than any
    // student, and the flood is far faster per visitor than the rush.
    const perRushVisitor = Math.max(
      ...[...rushVisitors].map((id) => rushLines.filter((l) => l.visitor_id === id).length),
    );
    expect(floodLines.length).toBeGreaterThanOrEqual(10 * perRushVisitor);
    const span = (ls: RequestLogLine[]) =>
      Math.max(1, Date.parse(ls.at(-1)?.ts ?? "") - Date.parse(ls[0]?.ts ?? "")) / 1000;
    expect(floodLines.length / span(floodLines)).toBeGreaterThan(
      (10 * rushLines.length) / span(rushLines) / rushVisitors.size,
    );
  }, 20_000);
});
