import { z } from "zod";
import type { LogCursor } from "../sentinel/tail.js";
import { inTransaction, type Db } from "./database.js";

const cursorRow = z.object({ inode: z.number(), byte_offset: z.number() });

export function loadCursor(db: Db, file: string): LogCursor | undefined {
  const row = db.prepare("SELECT inode, byte_offset FROM log_cursor WHERE file = ?").get(file);
  if (row === undefined) return undefined;
  const parsed = cursorRow.parse(row);
  return { inode: parsed.inode, offset: parsed.byte_offset };
}

/** Saves the reading position. Callers run it in the same transaction as the rows it covers. */
export function saveCursor(db: Db, file: string, cursor: LogCursor, nowMs: number): void {
  inTransaction(db, () => {
    db.prepare(
      `INSERT INTO log_cursor (file, inode, byte_offset, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (file) DO UPDATE SET inode = excluded.inode, byte_offset = excluded.byte_offset,
         updated_at = excluded.updated_at`,
    ).run(file, cursor.inode, cursor.offset, new Date(nowMs).toISOString());
  });
}
