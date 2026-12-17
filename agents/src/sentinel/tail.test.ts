import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { segmentName } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { appendLog, cleanTempDirs, tempDir } from "../testing/support.js";
import { listSegments, readNewLines } from "./tail.js";

afterEach(cleanTempDirs);

const A = "aaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbb";
const seg = (n: number, boot = A): string => segmentName(boot, n);

describe("readNewLines", () => {
  it("returns nothing while there is no log yet, or no folder", () => {
    expect(readNewLines(tempDir(), undefined, 1024)).toEqual({
      lines: [],
      cursor: undefined,
      lostTrack: false,
    });
    expect(readNewLines(join(tempDir(), "missing"), undefined, 1024).lines).toEqual([]);
  });

  it("reads complete lines and leaves a partial last line in the live segment for later", () => {
    const dir = tempDir();
    writeFileSync(join(dir, seg(0)), "a\nb\npart");
    const first = readNewLines(dir, undefined, 1024);
    expect(first.lines).toEqual(["a", "b"]);
    expect(first.cursor).toEqual({ segment: seg(0), offset: 4 });

    appendLog(dir, ["ial"], seg(0));
    const second = readNewLines(dir, first.cursor, 1024);
    expect(second.lines).toEqual(["partial"]);
    expect(readNewLines(dir, second.cursor, 1024).lines).toEqual([]);
  });

  it("ignores files that are not segments", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "requests.jsonl"), "old\n");
    writeFileSync(join(dir, "traffic-truth.jsonl"), "secret\n");
    appendLog(dir, ["1"], seg(0));
    expect(readNewLines(dir, undefined, 1024).lines).toEqual(["1"]);
  });

  it("moves to the next segment only after finishing the current one", () => {
    const dir = tempDir();
    appendLog(dir, ["1", "2"], seg(0));
    const first = readNewLines(dir, undefined, 1024);
    // The writer finishes segment 0 and starts segment 1 while Sentinel isn't looking.
    appendLog(dir, ["3"], seg(0));
    appendLog(dir, ["4", "5"], seg(1));
    const second = readNewLines(dir, first.cursor, 1024);
    expect(second.lines).toEqual(["3", "4", "5"]);
    expect(second.cursor).toEqual({ segment: seg(1), offset: 4 });
    expect(second.lostTrack).toBe(false);
  });

  it("loses no line and reads none twice when a new segment starts mid-read", () => {
    const dir = tempDir();
    const all = Array.from({ length: 40 }, (_, i) => `line-${String(i).padStart(2, "0")}`);
    const read: string[] = [];
    let cursor;
    // Write in small bursts across three segments, reading with a small budget in between.
    for (let i = 0; i < all.length; i += 1) {
      appendLog(dir, [all[i] ?? ""], seg(Math.floor(i / 15)));
      if (i % 3 === 0) {
        const result = readNewLines(dir, cursor, 24);
        read.push(...result.lines);
        cursor = result.cursor;
      }
    }
    for (let i = 0; i < 20; i += 1) {
      const result = readNewLines(dir, cursor, 24);
      read.push(...result.lines);
      cursor = result.cursor;
    }
    expect(read).toEqual(all);
  });

  it("follows a shop restart: the new boot's segment comes after the old one", () => {
    const dir = tempDir();
    appendLog(dir, ["a1", "a2"], seg(0, A));
    const first = readNewLines(dir, undefined, 1024);
    appendLog(dir, ["a3"], seg(0, A));
    appendLog(dir, ["b1"], seg(1, B));
    const second = readNewLines(dir, first.cursor, 1024);
    expect(second.lines).toEqual(["a3", "b1"]);
    expect(second.cursor?.segment).toBe(seg(1, B));
  });

  it("drops a partial last line in a finished segment instead of waiting for it forever", () => {
    const dir = tempDir();
    appendLog(dir, ["1"], seg(0));
    const first = readNewLines(dir, undefined, 1024);
    writeFileSync(join(dir, seg(0)), "1\n2\ncut");
    appendLog(dir, ["3"], seg(1));
    expect(readNewLines(dir, first.cursor, 1024).lines).toEqual(["2", "3"]);
  });

  it("reports lost track when its segment was deleted, and goes on with the next one", () => {
    const dir = tempDir();
    appendLog(dir, ["1"], seg(0));
    const first = readNewLines(dir, undefined, 1024);
    appendLog(dir, ["2"], seg(1));
    appendLog(dir, ["3"], seg(2));
    rmSync(join(dir, seg(0)));
    rmSync(join(dir, seg(1)));
    expect(readNewLines(dir, first.cursor, 1024)).toMatchObject({ lines: ["3"], lostTrack: true });
  });

  it("starts from the oldest segment when its segment is gone and nothing newer exists", () => {
    const dir = tempDir();
    appendLog(dir, ["fresh"], seg(0, B));
    const result = readNewLines(dir, { segment: seg(5, A), offset: 10 }, 1024);
    expect(result).toMatchObject({ lines: ["fresh"], lostTrack: true });
    expect(readNewLines(dir, { segment: "garbage", offset: 0 }, 1024).lostTrack).toBe(true);
  });

  it("reads at most maxBytes per call and continues where it stopped", () => {
    const dir = tempDir();
    appendLog(dir, ["aaaa", "bbbb", "cccc"], seg(0));
    const first = readNewLines(dir, undefined, 11);
    expect(first.lines).toEqual(["aaaa", "bbbb"]);
    expect(readNewLines(dir, first.cursor, 11).lines).toEqual(["cccc"]);
  });

  it("skips one line longer than the whole budget rather than stalling", () => {
    const dir = tempDir();
    appendLog(dir, ["x".repeat(50), "ok"], seg(0));
    const first = readNewLines(dir, undefined, 10);
    expect(first.lines).toEqual([]);
    expect(first.cursor?.offset).toBe(10);
    // The rest of the long line is then read as one (bad) line, and parsing drops it.
    const rest = readNewLines(dir, first.cursor, 1024);
    expect(rest.lines).toEqual(["x".repeat(40), "ok"]);
  });

  it("never drops half a line because an earlier segment used part of the budget", () => {
    const dir = tempDir();
    appendLog(dir, ["aaaa"], seg(0));
    const long = "y".repeat(20);
    appendLog(dir, [long, "ok"], seg(1));
    const first = readNewLines(dir, undefined, 15);
    expect(first.lines).toEqual(["aaaa"]);
    expect(first.cursor).toEqual({ segment: seg(1), offset: 0 });
    expect(readNewLines(dir, first.cursor, 30).lines).toEqual([long, "ok"]);
  });

  it("lists segments in write order with their sizes", () => {
    const dir = tempDir();
    appendLog(dir, ["22"], seg(2, B));
    appendLog(dir, ["1"], seg(1, A));
    expect(listSegments(dir).map((s) => [s.n, s.size])).toEqual([
      [1, 2],
      [2, 3],
    ]);
  });
});
