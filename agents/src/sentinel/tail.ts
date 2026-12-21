import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseSegmentName, sortSegments } from "@night-watch/shared";

/** The key Sentinel's cursor is stored under (one request log per folder). */
export const LOG_CURSOR_KEY = "requests";

/** Where Sentinel has read up to: a segment file name and a byte offset in it. */
export interface LogCursor {
  readonly segment: string;
  readonly offset: number;
}

export interface TailResult {
  /** Complete lines read, without their newline. */
  readonly lines: string[];
  /** The position after the last complete line read. Unchanged when nothing new was read. */
  readonly cursor: LogCursor | undefined;
  /** True when the cursor's segment was deleted before it was finished (lines were lost). */
  readonly lostTrack: boolean;
}

interface Segment {
  readonly name: string;
  readonly n: number;
  readonly path: string;
  readonly size: number;
}

/** How a log names its segments: the request log's `requests-*`, or the ssh-trap's `ssh-*`. */
export interface SegmentNaming {
  readonly sort: (names: readonly string[]) => readonly { name: string; n: number }[];
  readonly parse: (name: string) => { n: number } | undefined;
}

export const REQUEST_SEGMENTS: SegmentNaming = { sort: sortSegments, parse: parseSegmentName };

/** The folder's segments in write order, with their current sizes. */
export function listSegments(dir: string, naming: SegmentNaming = REQUEST_SEGMENTS): Segment[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const segments: Segment[] = [];
  for (const { name, n } of naming.sort(names)) {
    const path = join(dir, name);
    try {
      segments.push({ name, n, path, size: statSync(path).size });
    } catch {
      // Deleted between the listing and the stat: skip it.
    }
  }
  return segments;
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

/** Where to start: the cursor's segment, or, if it is gone, the next segment after it. */
function startAt(
  segments: readonly Segment[],
  cursor: LogCursor | undefined,
  naming: SegmentNaming,
): { index: number; offset: number; lostTrack: boolean } {
  if (cursor === undefined) return { index: 0, offset: 0, lostTrack: false };
  const found = segments.findIndex((s) => s.name === cursor.segment);
  if (found >= 0) {
    const size = segments[found]?.size ?? 0;
    return { index: found, offset: Math.min(cursor.offset, size), lostTrack: false };
  }
  const n = naming.parse(cursor.segment)?.n ?? -1;
  const next = segments.findIndex((s) => s.n > n);
  return { index: next === -1 ? 0 : next, offset: 0, lostTrack: true };
}

/**
 * Reads new complete lines after `cursor`, in (segment, byte offset) order. It moves to the next
 * segment only after finishing the current one, and a segment is finished only once a later
 * segment exists (the writer never goes back to it). A partial last line is left for the next read
 * in the live segment and dropped in a finished one (it can never be completed). Reads at most
 * `maxBytes` per call.
 */
export function readNewLines(
  dir: string,
  cursor: LogCursor | undefined,
  maxBytes: number,
  naming: SegmentNaming = REQUEST_SEGMENTS,
): TailResult {
  const segments = listSegments(dir, naming);
  if (segments.length === 0) return { lines: [], cursor, lostTrack: false };

  const start = startAt(segments, cursor, naming);
  const lostTrack = start.lostTrack;
  let { index, offset } = start;
  const lines: string[] = [];
  let budget = maxBytes;
  let position: LogCursor | undefined = cursor;
  for (; index < segments.length && budget > 0; index += 1) {
    const segment = segments[index];
    if (segment === undefined) break;
    const finished = index < segments.length - 1;
    const length = Math.min(segment.size - offset, budget);
    if (length > 0) {
      const chunk = readRange(segment.path, offset, length);
      const end = chunk.lastIndexOf(0x0a);
      const toEnd = offset + length >= segment.size;
      if (end >= 0) {
        const text = chunk.subarray(0, end).toString("utf8");
        lines.push(...text.split("\n").filter((line) => line.trim() !== ""));
        offset += end + 1;
        budget -= end + 1;
      } else if (length === budget && budget === maxBytes) {
        // One line longer than the whole budget: skip it rather than stall forever. Only when the
        // whole budget was free: a line cut short because an earlier segment used part of the
        // budget is read in full by the next call.
        offset += length;
        budget = 0;
      }
      if (finished && toEnd) offset = segment.size;
    }
    position = { segment: segment.name, offset };
    if (finished && offset >= segment.size) offset = 0;
    else break;
  }
  return { lines, cursor: position, lostTrack };
}
