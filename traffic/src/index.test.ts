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
  it("prints help, saying that Ctrl-C aborts requests in flight", async () => {
    const io = captureIo();
    expect(await main(["--help"], {}, io)).toBe(0);
    const help = io.lines.join("\n");
    expect(help).toMatch(/--allow-remote/);
    expect(help).toMatch(/Ctrl-C .* in flight are aborted/s);
    expect(help).not.toMatch(/after in-flight requests/);
  });

  it("exits 2 on bad options or a target that doesn't resolve to loopback", async () => {
    const io = captureIo();
    const lookup = (host: string) =>
      Promise.resolve(host === "quillprint" ? [{ address: "10.1.2.3", family: 4 }] : []);
    expect(await main(["--pattern", "ddos"], {}, io)).toBe(2);
    expect(
      await main(["--pattern", "quiet", "--target", "http://quillprint/"], {}, io, [], { lookup }),
    ).toBe(2);
    expect(io.errors.join("\n")).toMatch(/10\.1\.2\.3, which is not loopback/);
    expect(await main(["--pattern", "quiet", "--target", "http://0.0.0.0:3000"], {}, io)).toBe(2);
  });

  it("warns when --max-requests is below the plan, and refuses with --strict", async () => {
    const server = await localServer();
    const dir = tempDir();
    const io = captureIo();
    const args = ["--pattern", "bot-flood", "--target", server.url, "--max-requests", "3"];
    expect(await main([...args, "--strict", "--truth-dir", dir], {}, io)).toBe(2);
    expect(io.errors.join("\n")).toMatch(/below the 3000 requests planned/);
    expect(io.errors.join("\n")).toMatch(/--strict/);
    expect(server.count()).toBe(0);
    const relaxed = captureIo();
    expect(await main([...args, "--max-rps", "100", "--truth-dir", dir], {}, relaxed)).toBe(0);
    expect(relaxed.errors.join("\n")).toMatch(/warning: --max-requests 3 is below/);
    expect(server.count()).toBe(3);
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
        "100",
        "--seed",
        "1",
      ],
      { NW_TRUTH_DIR: dir },
      io,
    );
    expect(code).toBe(0);
    expect(server.count()).toBe(12);
    expect(io.lines[0]).toMatch(/pinned to 127\.0\.0\.1/);
    expect(io.lines.some((l) => /^run-[0-9a-f]{8}-0-bot-flood: sent 12/.test(l))).toBe(true);
    const truth = readFileSync(join(dir, TRUTH_FILE), "utf8");
    expect(truth).toContain('"event":"started"');
    expect(truth).toContain('"event":"ended"');
    expect(truth).toContain('"pattern":"bot-flood"');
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
        "--truth-dir",
        dir,
      ],
      {},
      io,
      ["SIGUSR2"],
    );
    setTimeout(() => process.kill(process.pid, "SIGUSR2"), 150);
    expect(await running).toBe(0);
    expect(io.errors).toContain("stopping: aborting requests in flight...");
    expect(readFileSync(join(dir, TRUTH_FILE), "utf8")).toContain('"event":"ended"');
    expect(io.lines.some((l) => /bot-flood: sent \d+, failed 0, (cut \d+, )?aborted/.test(l))).toBe(
      true,
    );
    expect(server.count()).toBeLessThan(20);
    expect(process.listenerCount("SIGUSR2")).toBe(listeners);
  });

  it("describes a wave without statuses", () => {
    const text = describeWave({
      truth: {
        event: "ended",
        run_id: "run-1",
        wave_id: "w",
        pattern: "quiet",
        started_at: "2026-01-01T00:00:00.000Z",
        ended_at: "2026-01-01T00:00:01.000Z",
        visitor_ids: ["v-1"],
        address: "mixed",
        expected_verdict: "normal",
        sent: 0,
        failed: 2,
      },
      sent: 0,
      failed: 2,
      cut: 0,
      statuses: {},
      stopped: "completed",
    });
    expect(text).toBe("w: sent 0, failed 2, completed");
    const cut = describeWave({
      truth: {
        event: "ended",
        run_id: "run-1",
        wave_id: "w",
        pattern: "quiet",
        started_at: "2026-01-01T00:00:00.000Z",
        ended_at: "2026-01-01T00:00:01.000Z",
        visitor_ids: ["v-1"],
        address: "mixed",
        expected_verdict: "normal",
        sent: 3,
        failed: 0,
      },
      sent: 3,
      failed: 0,
      cut: 1,
      statuses: { "200": 3 },
      stopped: "aborted",
    });
    expect(cut).toBe("w: sent 3, failed 0, cut 1, aborted [200x3]");
  });
});
