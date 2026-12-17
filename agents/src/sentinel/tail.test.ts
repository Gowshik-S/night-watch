import { renameSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendLog, cleanTempDirs, tempDir } from "../testing/support.js";
import { LIVE_LOG, readNewLines } from "./tail.js";

afterEach(cleanTempDirs);

const live = (dir: string): string => join(dir, LIVE_LOG);

describe("readNewLines", () => {
  it("returns nothing while there is no log yet", () => {
    expect(readNewLines(tempDir(), undefined, 1024)).toEqual({
      lines: [],
      cursor: undefined,
      lostTrack: false,
    });
  });

  it("reads complete lines and leaves a partial last line for later", () => {
    const dir = tempDir();
    writeFileSync(live(dir), "a\nb\npart");
    const first = readNewLines(dir, undefined, 1024);
    expect(first.lines).toEqual(["a", "b"]);
    expect(first.cursor).toEqual({ inode: statSync(live(dir)).ino, offset: 4 });

    appendLog(dir, ["ial"]);
    const second = readNewLines(dir, first.cursor, 1024);
    expect(second.lines).toEqual(["partial"]);
    expect(readNewLines(dir, second.cursor, 1024).lines).toEqual([]);
  });

  it("follows rotation: finishes the rotated file, then reads the new live file", () => {
    const dir = tempDir();
    appendLog(dir, ["1", "2"]);
    const first = readNewLines(dir, undefined, 1024);
    appendLog(dir, ["3"]);
    renameSync(live(dir), `${live(dir)}.1`);
    appendLog(dir, ["4", "5"]);
    const second = readNewLines(dir, first.cursor, 1024);
    expect(second.lines).toEqual(["3", "4", "5"]);
    expect(second.cursor?.inode).toBe(statSync(live(dir)).ino);
    expect(second.lostTrack).toBe(false);
  });

  it("follows two rotations between reads, oldest file first", () => {
    const dir = tempDir();
    appendLog(dir, ["1"]);
    const first = readNewLines(dir, undefined, 1024);
    appendLog(dir, ["2"]);
    renameSync(live(dir), `${live(dir)}.1`);
    appendLog(dir, ["3"]);
    renameSync(`${live(dir)}.1`, `${live(dir)}.2`);
    renameSync(live(dir), `${live(dir)}.1`);
    appendLog(dir, ["4"]);
    expect(readNewLines(dir, first.cursor, 1024).lines).toEqual(["2", "3", "4"]);
  });

  it("drops a partial last line in a rotated file instead of waiting for it forever", () => {
    const dir = tempDir();
    appendLog(dir, ["1"]);
    const first = readNewLines(dir, undefined, 1024);
    writeFileSync(live(dir), "1\n2\ncut", { flag: "w" });
    renameSync(live(dir), `${live(dir)}.1`);
    appendLog(dir, ["3"]);
    expect(readNewLines(dir, first.cursor, 1024).lines).toEqual(["2", "3"]);
  });

  it("reports lost track when the cursor's file is gone, and starts on the live file", () => {
    const dir = tempDir();
    appendLog(dir, ["new"]);
    const result = readNewLines(dir, { inode: 123_456_789, offset: 10 }, 1024);
    expect(result).toMatchObject({ lines: ["new"], lostTrack: true });
  });

  it("starts again from the top when the live file was truncated", () => {
    const dir = tempDir();
    appendLog(dir, ["one", "two"]);
    const first = readNewLines(dir, undefined, 1024);
    truncateSync(live(dir), 0);
    appendLog(dir, ["x"]);
    expect(readNewLines(dir, first.cursor, 1024).lines).toEqual(["x"]);
  });

  it("reads at most maxBytes per call and continues where it stopped", () => {
    const dir = tempDir();
    appendLog(dir, ["aaaa", "bbbb", "cccc"]);
    const first = readNewLines(dir, undefined, 11);
    expect(first.lines).toEqual(["aaaa", "bbbb"]);
    expect(readNewLines(dir, first.cursor, 11).lines).toEqual(["cccc"]);
  });

  it("skips one line longer than the whole budget rather than stalling", () => {
    const dir = tempDir();
    appendLog(dir, ["x".repeat(50), "ok"]);
    const first = readNewLines(dir, undefined, 10);
    expect(first.lines).toEqual([]);
    expect(first.cursor?.offset).toBe(10);
    // The rest of the long line is then read as one (bad) line, and parsing drops it.
    const rest = readNewLines(dir, first.cursor, 1024);
    expect(rest.lines).toEqual(["x".repeat(40), "ok"]);
  });
});
