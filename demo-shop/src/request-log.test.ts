import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRequestLogLine, segmentName, sortSegments } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  RequestLogWriter,
  fsyncDir,
  nodeLogFs,
  writeFully,
  type LogFs,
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

const BOOT_A = "aaaaaaaaaaaaaaaa";
const BOOT_B = "bbbbbbbbbbbbbbbb";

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

const lineBytes = Buffer.byteLength(`${JSON.stringify({ ...line, boot_id: BOOT_A, seq: 0 })}\n`);

function readLines(path: string): string[] {
  return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

/** Every line in the folder, segment by segment in write order. */
function allLines(dir: string) {
  return sortSegments(readdirSync(dir)).flatMap((s) =>
    readLines(join(dir, s.name)).map(parseRequestLogLine),
  );
}

function writer(dir: string, bootId = BOOT_A, maxBytes = 1_000_000, maxFiles = 10, fs?: LogFs) {
  return new RequestLogWriter({ dir, bootId, maxBytes, maxFiles }, fs);
}

describe("request log writer", () => {
  it("creates the folder and writes valid JSON lines with boot_id and increasing seq", () => {
    const dir = join(tempDir(), "nested", "logs");
    const log = writer(dir);
    log.write(line);
    const second = log.write({ ...line, status: 404, outcome: "error" });
    log.close();
    expect(second).toMatchObject({ boot_id: BOOT_A, seq: 1 });
    expect(readdirSync(dir)).toEqual([segmentName(BOOT_A, 0)]);
    const lines = allLines(dir);
    expect(lines.map((l) => [l.boot_id, l.seq])).toEqual([
      [BOOT_A, 0],
      [BOOT_A, 1],
    ]);
    expect(lines[1]).toMatchObject({ status: 404, outcome: "error" });
    expect(Object.keys(lines[0] ?? {}).slice(0, 3)).toEqual(["ts", "boot_id", "seq"]);
  });

  it("starts a new segment on every start, numbered after the ones already there", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "notes.txt"), "not a segment\n");
    const first = writer(dir, BOOT_A);
    first.write(line);
    first.close();
    // A restart: seq starts at 0 again, but the boot_id and the segment differ.
    const second = writer(dir, BOOT_B);
    expect(second.write(line)).toMatchObject({ boot_id: BOOT_B, seq: 0 });
    second.close();
    expect(sortSegments(readdirSync(dir)).map((s) => s.name)).toEqual([
      segmentName(BOOT_A, 0),
      segmentName(BOOT_B, 1),
    ]);
    expect(allLines(dir).map((l) => `${l.boot_id}:${String(l.seq)}`)).toEqual([
      `${BOOT_A}:0`,
      `${BOOT_B}:0`,
    ]);
  });

  it("never renames segments: a full one is closed and the next number is created", () => {
    const dir = tempDir();
    const log = writer(dir, BOOT_A, lineBytes * 2, 10);
    for (let i = 0; i < 5; i += 1) log.write(line);
    expect(log.segment).toBe(segmentName(BOOT_A, 2));
    log.close();
    const segments = sortSegments(readdirSync(dir));
    expect(segments.map((s) => s.n)).toEqual([0, 1, 2]);
    expect(segments.map((s) => readLines(join(dir, s.name)).length)).toEqual([2, 2, 1]);
    expect(allLines(dir).map((l) => l.seq)).toEqual([0, 1, 2, 3, 4]);
  });

  it("keeps only maxFiles segments, deleting the oldest across restarts", () => {
    const dir = tempDir();
    const first = writer(dir, BOOT_A, lineBytes, 3);
    for (let i = 0; i < 3; i += 1) first.write(line);
    first.close();
    const second = writer(dir, BOOT_B, lineBytes, 3);
    second.write(line);
    second.close();
    expect(sortSegments(readdirSync(dir)).map((s) => s.name)).toEqual([
      segmentName(BOOT_A, 1),
      segmentName(BOOT_A, 2),
      segmentName(BOOT_B, 3),
    ]);
  });

  it("closes safely twice and refuses writes after closing", () => {
    const log = writer(tempDir());
    log.close();
    log.close();
    expect(() => log.write(line)).toThrow(/closed/);
  });

  it("reports its health", () => {
    const log = writer(tempDir());
    log.write(line);
    expect(log.health()).toEqual({
      ok: true,
      segment: segmentName(BOOT_A, 0),
      lines_written: 1,
      lines_dropped: 0,
      write_errors: 0,
      last_error: undefined,
    });
    expect(log.bootId).toBe(BOOT_A);
    log.close();
    expect(log.health().ok).toBe(false);
  });
});

describe("request log writer on a failing disk", () => {
  /** Real file calls, with the next `failures` writes failing (after writing `partial` bytes). */
  function flakyFs(state: { failures: number; partial: number; failOpen?: number }): LogFs {
    return {
      ...nodeLogFs,
      open: (path) => {
        if ((state.failOpen ?? 0) > 0) {
          state.failOpen = (state.failOpen ?? 0) - 1;
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        }
        return nodeLogFs.open(path);
      },
      write: (fd, buffer, offset, length) => {
        if (state.failures > 0) {
          state.failures -= 1;
          if (state.partial > 0)
            nodeLogFs.write(fd, buffer, offset, Math.min(state.partial, length));
          throw Object.assign(new Error("disk failed"), { code: "EIO" });
        }
        return nodeLogFs.write(fd, buffer, offset, length);
      },
    };
  }

  it("loops over short writes until every byte is written", () => {
    const chunks: number[] = [];
    const fs: LogFs = {
      ...nodeLogFs,
      write: (_fd, _buffer, _offset, length) => {
        const n = Math.min(3, length);
        chunks.push(n);
        return n;
      },
    };
    writeFully(fs, 0, Buffer.from("abcdefgh"));
    expect(chunks).toEqual([3, 3, 2]);
    const stuck: LogFs = { ...nodeLogFs, write: () => 0 };
    expect(() => {
      writeFully(stuck, 0, Buffer.from("x"));
    }).toThrow(/no progress/);
  });

  it("moves to a fresh segment after a failed write and keeps logging", () => {
    const dir = tempDir();
    const state = { failures: 1, partial: 10 };
    const log = writer(dir, BOOT_A, 1_000_000, 10, flakyFs(state));
    const written = log.write(line);
    expect(written.seq).toBe(0);
    log.write(line);
    const health = log.health();
    expect(health).toMatchObject({
      ok: true,
      lines_written: 2,
      write_errors: 1,
      last_error: "EIO",
    });
    log.close();
    const segments = sortSegments(readdirSync(dir));
    expect(segments.map((s) => s.n)).toEqual([0, 1]);
    // The abandoned segment holds only the cut-off start of a line; both lines are whole in the next.
    expect(readFileSync(join(dir, segments[0]?.name ?? ""), "utf8")).not.toContain("\n");
    expect(
      readLines(join(dir, segments[1]?.name ?? "")).map((l) => parseRequestLogLine(l).seq),
    ).toEqual([0, 1]);
  });

  it("drops a line it can't write anywhere, reports it, and recovers later", () => {
    const dir = tempDir();
    const state = { failures: 2, partial: 0 };
    const log = writer(dir, BOOT_A, 1_000_000, 10, flakyFs(state));
    log.write(line);
    expect(log.health()).toMatchObject({ ok: false, lines_dropped: 1, write_errors: 2 });
    log.write(line);
    expect(log.health()).toMatchObject({ ok: true, lines_written: 1, lines_dropped: 1 });
    log.close();
    expect(allLines(dir).map((l) => l.seq)).toEqual([1]);
  });

  it("keeps trying to open a segment when the folder is full", () => {
    const dir = tempDir();
    const state = { failures: 0, partial: 0, failOpen: 1 };
    const log = writer(dir, BOOT_A, 1_000_000, 10, flakyFs(state));
    expect(log.segment).toBeUndefined();
    expect(log.health()).toMatchObject({ ok: false, last_error: "ENOSPC" });
    log.write(line);
    expect(log.health()).toMatchObject({ ok: true, lines_written: 1 });
    log.close();
    expect(allLines(dir).map((l) => l.seq)).toEqual([0]);
  });

  it("survives failing fsync and close calls", () => {
    const dir = tempDir();
    const fs: LogFs = {
      ...nodeLogFs,
      fsync: () => {
        throw new Error("fsync failed");
      },
    };
    const log = writer(dir, BOOT_A, lineBytes, 10, fs);
    log.write(line);
    log.write(line);
    expect(log.health().write_errors).toBe(1);
    log.close();
    expect(allLines(dir)).toHaveLength(2);
  });

  it("fsyncs a folder, and ignores folders it can't open", () => {
    expect(() => {
      fsyncDir(tempDir());
    }).not.toThrow();
    expect(() => {
      fsyncDir(join(tempDir(), "missing"));
    }).not.toThrow();
  });
});
