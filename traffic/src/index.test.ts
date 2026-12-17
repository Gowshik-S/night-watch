import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TRAFFIC_PATTERNS, TRUTH_FILE, isTrafficPattern } from "./index.js";
import { describeWave, main, type CliIo } from "./main.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nw-cli-"));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** A local HTTP server that answers 200 to everything and counts requests. */
async function localServer(): Promise<{ url: string; count: () => number }> {
  let requests = 0;
  const server: Server = createServer((_req, res) => {
    requests += 1;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      ),
  );
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    count: () => requests,
  };
}

function captureIo(): CliIo & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l) };
}

it("recognises the five traffic patterns and nothing else", () => {
  expect(TRAFFIC_PATTERNS).toHaveLength(5);
  expect(TRAFFIC_PATTERNS.every(isTrafficPattern)).toBe(true);
  expect(isTrafficPattern("ddos")).toBe(false);
});

describe("cli", () => {
  it("prints help", async () => {
    const io = captureIo();
    expect(await main(["--help"], {}, io)).toBe(0);
    expect(io.lines.join("\n")).toMatch(/--allow-remote/);
  });

  it("exits 2 on bad options or a remote target", async () => {
    const io = captureIo();
    expect(await main(["--pattern", "ddos"], {}, io)).toBe(2);
    expect(await main(["--pattern", "quiet", "--target", "https://example.com"], {}, io)).toBe(2);
    expect(io.errors.join("\n")).toMatch(/allow-remote/);
  });

  it("runs a pattern against a local target and writes the truth file", async () => {
    const server = await localServer();
    const dir = tempDir();
    const io = captureIo();
    const code = await main(
      [
        "--pattern",
        "bot-flood",
        "--target",
        server.url,
        "--max-requests",
        "12",
        "--max-rps",
        "200",
        "--seed",
        "1",
      ],
      { NW_LOG_DIR: dir },
      io,
    );
    expect(code).toBe(0);
    expect(server.count()).toBe(12);
    expect(io.lines.some((l) => l.includes("wave-1-0-bot-flood: sent 12"))).toBe(true);
    expect(readFileSync(join(dir, TRUTH_FILE), "utf8")).toContain('"pattern":"bot-flood"');
  });

  it("stops cleanly on a signal", async () => {
    const server = await localServer();
    const dir = tempDir();
    const io = captureIo();
    const listeners = process.listenerCount("SIGUSR2");
    const running = main(
      [
        "--pattern",
        "bot-flood",
        "--target",
        server.url,
        "--max-rps",
        "20",
        "--duration",
        "60",
        "--log-dir",
        dir,
      ],
      {},
      io,
      ["SIGUSR2"],
    );
    setTimeout(() => process.emit("SIGUSR2", "SIGUSR2"), 150);
    expect(await running).toBe(0);
    expect(io.errors).toContain("stopping...");
    expect(io.lines.some((l) => /bot-flood: sent \d+, failed 0, aborted/.test(l))).toBe(true);
    expect(server.count()).toBeLessThan(20);
    expect(process.listenerCount("SIGUSR2")).toBe(listeners);
  });

  it("describes a wave without statuses", () => {
    const text = describeWave({
      truth: {
        wave_id: "w",
        pattern: "quiet",
        started_at: "2026-01-01T00:00:00.000Z",
        ended_at: "2026-01-01T00:00:01.000Z",
        visitor_ids: ["v-1"],
        address: "mixed",
        expected_verdict: "normal",
      },
      sent: 0,
      failed: 2,
      statuses: {},
      stopped: "completed",
    });
    expect(text).toBe("w: sent 0, failed 2, completed");
  });
});
