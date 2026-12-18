import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  TRAP_LOG_FILE,
  redactTrapLogLine,
  trapLogLineSchema,
  type TrapLogLine,
} from "@night-watch/shared";
import { z } from "zod";
import { loadCursor, saveCursor } from "../db/cursor.js";
import { inTransaction, type Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";

/** The key the trap log's reading position is stored under in `log_cursor`. */
export const TRAP_CURSOR_KEY = "trap";
export const DEFAULT_TRAP_READ_BYTES = 1024 * 1024;
/** How long copied trap requests are kept when no retention is given (`NW_TRAP_RETENTION_HOURS`). */
export const DEFAULT_TRAP_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface TrapRequest {
  readonly id: number;
  readonly ts: string;
  readonly visitorId: string | null;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly userAgent: string | null;
  readonly bodyBytes: number;
  readonly bodyPreview: string;
  readonly delayMs: number;
}

export interface TrapPollResult {
  readonly lines: number;
  readonly badLines: number;
  /** trap_requests rows deleted because they were older than the retention. */
  readonly pruned: number;
}

const requestRow = z.object({
  id: z.number(),
  ts: z.string(),
  visitor_id: z.string().nullable(),
  method: z.string(),
  path: z.string(),
  status: z.number(),
  user_agent: z.string().nullable(),
  body_bytes: z.number(),
  body_preview: z.string(),
  delay_ms: z.number(),
});

/** What trapped visitors sent the trap app, in order; optionally only one visitor's requests. */
export function listTrapRequests(db: Db, visitorId?: string): TrapRequest[] {
  return db
    .prepare(
      `SELECT id, ts, visitor_id, method, path, status, user_agent, body_bytes, body_preview, delay_ms
       FROM trap_requests WHERE (:visitor IS NULL OR visitor_id = :visitor) ORDER BY id`,
    )
    .all({ visitor: visitorId ?? null })
    .map((raw) => {
      const r = requestRow.parse(raw);
      return {
        id: r.id,
        ts: r.ts,
        visitorId: r.visitor_id,
        method: r.method,
        path: r.path,
        status: r.status,
        userAgent: r.user_agent,
        bodyBytes: r.body_bytes,
        bodyPreview: r.body_preview,
        delayMs: r.delay_ms,
      };
    });
}

/**
 * Parses trap log lines, keeping the valid ones, with credentials redacted again: the trap already
 * redacts what it writes, but a line from an older or tampered trap must not put one in the
 * database either. Pure.
 */
export function parseTrapLines(raw: readonly string[]): { lines: TrapLogLine[]; bad: number } {
  const lines: TrapLogLine[] = [];
  let bad = 0;
  for (const text of raw) {
    try {
      const parsed = trapLogLineSchema.safeParse(JSON.parse(text));
      if (parsed.success) lines.push(redactTrapLogLine(parsed.data));
      else bad += 1;
    } catch {
      bad += 1;
    }
  }
  return { lines, bad };
}

/**
 * Deletes trap requests copied before `before` (an ISO timestamp from the agents' clock): they only
 * feed the night's report, so keeping them longer would only keep what attackers sent. Returns how
 * many were deleted.
 */
export function pruneTrapRequests(db: Db, before: string): number {
  return inTransaction(db, () =>
    Number(db.prepare("DELETE FROM trap_requests WHERE created_at < ?").run(before).changes),
  );
}

function readFrom(path: string, offset: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  try {
    return buffer.subarray(0, readSync(fd, buffer, 0, length, offset));
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads the trap app's `trap.jsonl` (read-only) and copies new requests into `trap_requests`, so
 * the Reporter can say what the attacker tried. The byte offset is saved in the same transaction
 * as the rows, like Sentinel's request-log cursor: after a crash no line is copied twice or skipped.
 * Each poll also deletes rows older than the retention, with a `trap_requests_pruned` event.
 */
export class TrapReader {
  constructor(
    private readonly db: Db,
    private readonly options: {
      readonly logDir: string;
      readonly now?: () => number;
      readonly maxReadBytes?: number;
      /** How long copied requests are kept (agents' clock); default DEFAULT_TRAP_RETENTION_MS. */
      readonly retentionMs?: number;
    },
  ) {}

  poll(): TrapPollResult {
    const nowMs = (this.options.now ?? Date.now)();
    const copied = this.copy(nowMs);
    return { ...copied, pruned: this.prune(nowMs) };
  }

  /** Deletes rows older than the retention, and records how many in the same transaction. */
  private prune(nowMs: number): number {
    const beforeMs = nowMs - (this.options.retentionMs ?? DEFAULT_TRAP_RETENTION_MS);
    return inTransaction(this.db, () => {
      const pruned = pruneTrapRequests(this.db, new Date(beforeMs).toISOString());
      if (pruned > 0)
        appendEvent(
          this.db,
          { type: "trap_requests_pruned", data: { rows: pruned, before_ms: beforeMs } },
          nowMs,
        );
      return pruned;
    });
  }

  private copy(nowMs: number): Omit<TrapPollResult, "pruned"> {
    const path = join(this.options.logDir, TRAP_LOG_FILE);
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return { lines: 0, badLines: 0 };
    }
    const cursor = loadCursor(this.db, TRAP_CURSOR_KEY);
    // The file only ever grows; a smaller one is a new file, read from the start.
    const start = cursor === undefined || cursor.offset > size ? 0 : cursor.offset;
    const length = Math.min(size - start, this.options.maxReadBytes ?? DEFAULT_TRAP_READ_BYTES);
    if (length <= 0) return { lines: 0, badLines: 0 };
    const chunk = readFrom(path, start, length);
    const end = chunk.lastIndexOf(0x0a);
    if (end < 0) return { lines: 0, badLines: 0 };
    const raw = chunk
      .subarray(0, end)
      .toString("utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
    const parsed = parseTrapLines(raw);
    inTransaction(this.db, () => {
      const insert = this.db.prepare(
        `INSERT INTO trap_requests (ts, visitor_id, method, path, status, user_agent, body_bytes,
           body_preview, delay_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const createdAt = new Date(nowMs).toISOString();
      for (const line of parsed.lines)
        insert.run(
          line.ts,
          line.visitor_id,
          line.method,
          line.path,
          line.status,
          line.headers["user-agent"] ?? null,
          line.body_bytes,
          line.body_preview,
          line.delay_ms,
          createdAt,
        );
      saveCursor(
        this.db,
        TRAP_CURSOR_KEY,
        { segment: TRAP_LOG_FILE, offset: start + end + 1 },
        nowMs,
      );
    });
    return { lines: parsed.lines.length, badLines: parsed.bad };
  }
}
