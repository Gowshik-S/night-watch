import { z } from "zod";
import {
  emptyCounts,
  sumInto,
  type SubjectKind,
  type WindowCounts,
  type WindowRow,
} from "../sentinel/aggregate.js";
import { inTransaction, type Db } from "./database.js";

const COLUMNS = [
  "requests",
  "limited",
  "errors",
  "login_attempts",
  "failed_logins",
  "decoy_hits",
  "browse",
  "account",
  "uploads",
  "orders",
  "other",
  "req_bytes",
  "res_bytes",
  "duration_ms",
  "max_duration_ms",
  "ua_browser",
  "ua_script",
  "ua_unknown",
  "decoy_key_uses",
] as const;

const countsRow = z.object({
  subject: z.string(),
  address: z.string(),
  requests: z.number(),
  limited: z.number(),
  errors: z.number(),
  login_attempts: z.number(),
  failed_logins: z.number(),
  decoy_hits: z.number(),
  browse: z.number(),
  account: z.number(),
  uploads: z.number(),
  orders: z.number(),
  other: z.number(),
  req_bytes: z.number(),
  res_bytes: z.number(),
  duration_ms: z.number(),
  max_duration_ms: z.number(),
  ua_browser: z.number(),
  ua_script: z.number(),
  ua_unknown: z.number(),
  decoy_key_uses: z.number(),
  path_counts: z.string(),
});

const pathCounts = z.record(z.string(), z.number());

function toCounts(row: z.infer<typeof countsRow>): WindowCounts {
  return {
    requests: row.requests,
    limited: row.limited,
    errors: row.errors,
    loginAttempts: row.login_attempts,
    failedLogins: row.failed_logins,
    decoyHits: row.decoy_hits,
    decoyKeyUses: row.decoy_key_uses,
    browse: row.browse,
    account: row.account,
    uploads: row.uploads,
    orders: row.orders,
    other: row.other,
    reqBytes: row.req_bytes,
    resBytes: row.res_bytes,
    durationMs: row.duration_ms,
    maxDurationMs: row.max_duration_ms,
    uaBrowser: row.ua_browser,
    uaScript: row.ua_script,
    uaUnknown: row.ua_unknown,
    pathCounts: pathCounts.parse(JSON.parse(row.path_counts)),
  };
}

/** Appends traffic_windows rows. Rows are never edited afterwards (the database enforces it). */
export function insertWindows(db: Db, rows: readonly WindowRow[], nowMs: number): void {
  if (rows.length === 0) return;
  inTransaction(db, () => {
    const insert = db.prepare(
      `INSERT INTO traffic_windows (window_start_ms, window_ms, subject_kind, subject, address,
         ${COLUMNS.join(", ")}, path_counts, created_at)
       VALUES (${Array.from({ length: COLUMNS.length + 7 }, () => "?").join(", ")})`,
    );
    const createdAt = new Date(nowMs).toISOString();
    for (const row of rows) {
      insert.run(
        row.windowStartMs,
        row.windowMs,
        row.subjectKind,
        row.subject,
        row.address,
        row.requests,
        row.limited,
        row.errors,
        row.loginAttempts,
        row.failedLogins,
        row.decoyHits,
        row.browse,
        row.account,
        row.uploads,
        row.orders,
        row.other,
        row.reqBytes,
        row.resBytes,
        row.durationMs,
        row.maxDurationMs,
        row.uaBrowser,
        row.uaScript,
        row.uaUnknown,
        row.decoyKeyUses,
        JSON.stringify(row.pathCounts),
        createdAt,
      );
    }
  });
}

/** A subject's counts summed over buckets starting between `fromMs` and `toMs` (both included). */
export function sumWindow(
  db: Db,
  kind: SubjectKind,
  subject: string,
  fromMs: number,
  toMs: number = Number.MAX_SAFE_INTEGER,
): WindowCounts {
  const rows = db
    .prepare(
      `SELECT subject, address, ${COLUMNS.join(", ")}, path_counts FROM traffic_windows
       WHERE subject_kind = ? AND subject = ? AND window_start_ms >= ? AND window_start_ms <= ?
       ORDER BY id`,
    )
    .all(kind, subject, fromMs, toMs);
  return rows.reduce<WindowCounts>(
    (total, row) => sumInto(total, toCounts(countsRow.parse(row))),
    emptyCounts(),
  );
}

/** Per-visitor counts for every visitor seen behind `address` in buckets from `fromMs` to `toMs`. */
export function sumVisitorsAt(
  db: Db,
  address: string,
  fromMs: number,
  toMs: number = Number.MAX_SAFE_INTEGER,
): Map<string, WindowCounts> {
  const rows = db
    .prepare(
      `SELECT subject, address, ${COLUMNS.join(", ")}, path_counts FROM traffic_windows
       WHERE subject_kind = 'visitor' AND address = ? AND window_start_ms >= ? AND window_start_ms <= ?
       ORDER BY id`,
    )
    .all(address, fromMs, toMs);
  const perVisitor = new Map<string, WindowCounts>();
  for (const raw of rows) {
    const row = countsRow.parse(raw);
    perVisitor.set(
      row.subject,
      sumInto(perVisitor.get(row.subject) ?? emptyCounts(), toCounts(row)),
    );
  }
  return perVisitor;
}

/**
 * Deletes buckets that start before `beforeMs` (log time): they are only needed for the sliding
 * window, so keeping them all night would only grow the file. Returns how many were deleted.
 */
export function pruneWindows(db: Db, beforeMs: number): number {
  return inTransaction(db, () =>
    Number(
      db.prepare("DELETE FROM traffic_windows WHERE window_start_ms < ?").run(beforeMs).changes,
    ),
  );
}

export function countWindows(db: Db): number {
  const row = z
    .object({ n: z.number() })
    .parse(db.prepare("SELECT count(*) AS n FROM traffic_windows").get());
  return row.n;
}
