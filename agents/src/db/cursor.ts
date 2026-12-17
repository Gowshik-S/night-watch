import { z } from "zod";
import type { LogCursor } from "../sentinel/tail.js";
import { inTransaction, type Db } from "./database.js";

const cursorRow = z.object({ segment: z.string(), byte_offset: z.number() });
const bootRow = z.object({ boot_id: z.string(), max_seq: z.number() });

export function loadCursor(db: Db, file: string): LogCursor | undefined {
  const row = db.prepare("SELECT segment, byte_offset FROM log_cursor WHERE file = ?").get(file);
  if (row === undefined) return undefined;
  const parsed = cursorRow.parse(row);
  return { segment: parsed.segment, offset: parsed.byte_offset };
}

/** Saves the reading position. Callers run it in the same transaction as the rows it covers. */
export function saveCursor(db: Db, file: string, cursor: LogCursor, nowMs: number): void {
  inTransaction(db, () => {
    db.prepare(
      `INSERT INTO log_cursor (file, segment, byte_offset, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (file) DO UPDATE SET segment = excluded.segment, byte_offset = excluded.byte_offset,
         updated_at = excluded.updated_at`,
    ).run(file, cursor.segment, cursor.offset, new Date(nowMs).toISOString());
  });
}

/** The highest `seq` counted so far for each of the given demo-shop boots. */
export function loadBootMaxima(db: Db, bootIds: readonly string[]): Map<string, number> {
  const maxima = new Map<string, number>();
  const select = db.prepare("SELECT boot_id, max_seq FROM log_boots WHERE boot_id = ?");
  for (const bootId of new Set(bootIds)) {
    const row = select.get(bootId);
    if (row !== undefined) {
      const parsed = bootRow.parse(row);
      maxima.set(parsed.boot_id, parsed.max_seq);
    }
  }
  return maxima;
}

/** Raises the stored maxima (never lowers them). Run in the same transaction as the cursor. */
export function saveBootMaxima(db: Db, maxima: ReadonlyMap<string, number>, nowMs: number): void {
  inTransaction(db, () => {
    const upsert = db.prepare(
      `INSERT INTO log_boots (boot_id, max_seq, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (boot_id) DO UPDATE SET max_seq = max(max_seq, excluded.max_seq),
         updated_at = excluded.updated_at`,
    );
    for (const [bootId, seq] of maxima) upsert.run(bootId, seq, new Date(nowMs).toISOString());
  });
}
