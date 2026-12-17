import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRequestLogLine } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  REQUEST_LOG_FILE,
  RequestLogWriter,
  rotatedName,
  type UnsequencedLine,
} from "./request-log.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nw-log-"));
  dirs.push(dir);
  return dir;
}

const line: UnsequencedLine = {
  ts: "2026-01-01T00:00:00.000Z",
  visitor_id: "v-1",
  address: "direct",
  method: "GET",
  path: "/shops",
  status: 200,
  duration_ms: 1.5,
  req_bytes: 0,
  res_bytes: 100,
  user_agent_class: "browser",
  outcome: "ok",
};

function readLines(path: string): string[] {
  return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

describe("request log writer", () => {
  it("creates the folder and writes valid JSON lines with increasing seq", () => {
    const dir = join(tempDir(), "nested", "logs");
    const writer = new RequestLogWriter({ dir, maxBytes: 1_000_000, maxFiles: 2 });
    writer.write(line);
    const second = writer.write({ ...line, status: 404, outcome: "error" });
    writer.close();
    expect(second.seq).toBe(1);
    const lines = readLines(join(dir, REQUEST_LOG_FILE)).map(parseRequestLogLine);
    expect(lines.map((l) => l.seq)).toEqual([0, 1]);
    expect(lines[1]).toMatchObject({ status: 404, outcome: "error" });
    expect(Object.keys(lines[0] ?? {})[0]).toBe("ts");
  });

  it("appends to an existing file", () => {
    const dir = tempDir();
    writeFileSync(join(dir, REQUEST_LOG_FILE), "previous\n");
    const writer = new RequestLogWriter({ dir, maxBytes: 1_000_000, maxFiles: 2 });
    writer.write(line);
    writer.close();
    expect(readLines(join(dir, REQUEST_LOG_FILE))[0]).toBe("previous");
  });

  it("rotates by size and keeps only maxFiles rotated files", () => {
    const dir = tempDir();
    const size = Buffer.byteLength(`${JSON.stringify({ ...line, seq: 0 })}\n`);
    const writer = new RequestLogWriter({ dir, maxBytes: size * 2, maxFiles: 2 });
    for (let i = 0; i < 7; i += 1) writer.write(line);
    writer.close();
    expect(readdirSync(dir).sort()).toEqual(
      [rotatedName(0), rotatedName(1), rotatedName(2)].sort(),
    );
    const seqs = (n: number) =>
      readLines(join(dir, rotatedName(n))).map((l) => parseRequestLogLine(l).seq);
    expect(seqs(0)).toEqual([6]);
    expect(seqs(1)).toEqual([4, 5]);
    expect(seqs(2)).toEqual([2, 3]);
  });

  it("closes safely twice and refuses writes after closing", () => {
    const writer = new RequestLogWriter({ dir: tempDir(), maxBytes: 1024, maxFiles: 1 });
    writer.close();
    writer.close();
    expect(() => writer.write(line)).toThrow(/closed/);
  });

  it("names rotated files", () => {
    expect(rotatedName(0)).toBe("requests.jsonl");
    expect(rotatedName(3)).toBe("requests.jsonl.3");
  });
});
