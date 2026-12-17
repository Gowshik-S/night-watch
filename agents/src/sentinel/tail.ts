import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

/** The demo shop's live request log and its rotated copies (`requests.jsonl.1` is the newest). */
export const LIVE_LOG = "requests.jsonl";
export const MAX_ROTATED_FILES = 100;

/** Where Sentinel has read up to: a physical file (by inode) and a byte offset in it. */
export interface LogCursor {
  readonly inode: number;
  readonly offset: number;
}

export interface TailResult {
  /** Complete lines read, without their newline. */
  readonly lines: string[];
  /** The position after the last complete line read. Unchanged when nothing new was read. */
  readonly cursor: LogCursor | undefined;
  /** True when the cursor's file had rotated away and could not be found (lines were lost). */
  readonly lostTrack: boolean;
}

interface LogFile {
  readonly path: string;
  readonly inode: number;
  readonly size: number;
}

function fileInfo(path: string): LogFile | undefined {
  if (!existsSync(path)) return undefined;
  const stat = statSync(path);
  return { path, inode: stat.ino, size: stat.size };
}

/** Live file last; rotated files before it, oldest first. */
function logFiles(dir: string): LogFile[] {
  const files: LogFile[] = [];
  for (let n = MAX_ROTATED_FILES; n >= 1; n -= 1) {
    const info = fileInfo(join(dir, `${LIVE_LOG}.${String(n)}`));
    if (info !== undefined) files.push(info);
  }
  const live = fileInfo(join(dir, LIVE_LOG));
  if (live !== undefined) files.push(live);
  return files;
}

function readRange(path: string, start: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  try {
    const read = readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads new complete lines after `cursor`, following rotation: if the cursor's file was renamed to
 * `requests.jsonl.N`, it finishes that file, then the newer rotated files, then the live file. A
 * partial last line is left for the next read. Reads at most `maxBytes` per call. A file that
 * shrank under the same inode (truncated) is read again from the start.
 */
export function readNewLines(
  dir: string,
  cursor: LogCursor | undefined,
  maxBytes: number,
): TailResult {
  const files = logFiles(dir);
  const live = files.at(-1);
  if (live === undefined) return { lines: [], cursor, lostTrack: false };

  let index = files.length - 1;
  let offset = 0;
  let lostTrack = false;
  if (cursor !== undefined) {
    const found = files.findIndex((file) => file.inode === cursor.inode);
    if (found === -1) lostTrack = true;
    else {
      index = found;
      offset = cursor.offset <= (files[found]?.size ?? 0) ? cursor.offset : 0;
    }
  }

  const lines: string[] = [];
  let budget = maxBytes;
  let position: LogCursor | undefined = cursor;
  for (; index < files.length && budget > 0; index += 1) {
    const file = files[index];
    if (file === undefined) break;
    const rotated = index < files.length - 1;
    const length = Math.min(file.size - offset, budget);
    if (length > 0) {
      const chunk = readRange(file.path, offset, length);
      const end = chunk.lastIndexOf(0x0a);
      const toEof = offset + length >= file.size;
      if (end >= 0) {
        const text = chunk.subarray(0, end).toString("utf8");
        lines.push(...text.split("\n").filter((line) => line.trim() !== ""));
        offset += end + 1;
        budget -= end + 1;
      } else if (length === budget) {
        // One line longer than the whole budget: skip it rather than stall forever.
        offset += length;
        budget = 0;
      }
      // A rotated file is closed for good: a partial last line there will never be finished.
      if (rotated && toEof) offset = file.size;
    }
    position = { inode: file.inode, offset };
    const finished = offset >= file.size;
    if (rotated && finished) offset = 0;
    else break;
  }
  return { lines, cursor: position, lostTrack };
}
