/**
 * Reads the agents' night-shift log (`<NW_RUNS_DIR>/<night-id>/night-shift.log`, written by
 * agents/src/night-shift/writer.ts). Read only: at most the last `MAX_SHIFT_BYTES` of the file and
 * `MAX_SHIFT_LINES` lines, control characters removed and every line masked again.
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { maskText } from "../state/mask.js";

export const NIGHT_SHIFT_FILE = "night-shift.log";
export const MAX_SHIFT_BYTES = 256 * 1024;
export const MAX_SHIFT_LINES = 1000;
const NIGHT_ID = /^\d{4}-\d{2}-\d{2}$/;

export interface NightShiftLog {
  readonly lines: readonly string[];
  /** True when older lines were left out. */
  readonly truncated: boolean;
}

/** The tail of a file: its last `max` bytes, and whether anything before them was left out. */
function readTail(path: string, max: number): { text: string; cut: boolean } {
  const size = statSync(path).size;
  const length = Math.min(size, max);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  return { text: buffer.toString("utf8"), cut: size > max };
}

/** Lines as the screen shows them. Pure. */
export function shiftLines(text: string, cut: boolean): NightShiftLog {
  let lines = text.split("\n");
  // A cut read starts mid-line: drop the partial first line.
  if (cut) lines = lines.slice(1);
  lines = lines
    .map((line) => maskText(line.replace(/\p{Cc}/gu, " ")).trimEnd())
    .filter((line) => line !== "");
  const truncated = cut || lines.length > MAX_SHIFT_LINES;
  return { lines: lines.slice(-MAX_SHIFT_LINES), truncated };
}

/** The night's log, or null when there is none (yet). */
export function readNightShift(runsDir: string | null, nightId: string): NightShiftLog | null {
  if (runsDir === null || !NIGHT_ID.test(nightId)) return null;
  try {
    const { text, cut } = readTail(join(runsDir, nightId, NIGHT_SHIFT_FILE), MAX_SHIFT_BYTES);
    return shiftLines(text, cut);
  } catch {
    return null;
  }
}
