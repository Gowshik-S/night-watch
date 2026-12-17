import { requestLogLineSchema, type RequestLogLine } from "@night-watch/shared";
import type { SentinelThresholds } from "../config/thresholds.js";
import { loadCursor, saveCursor } from "../db/cursor.js";
import { inTransaction, type Db } from "../db/database.js";
import { closeQuietIncidents, upsertIncident } from "../db/incidents.js";
import { insertWindows, sumVisitorsAt, sumWindow } from "../db/windows.js";
import { aggregate, bucketStart, type SubjectKind } from "./aggregate.js";
import { detectTriggers } from "./detect.js";
import { summarizeEvidence } from "./evidence.js";
import { computeSignals } from "./signals.js";
import { LIVE_LOG, readNewLines } from "./tail.js";

export interface SentinelOptions {
  readonly logDir: string;
  readonly thresholds: SentinelThresholds;
  readonly now?: () => number;
  /** Most bytes read per poll. */
  readonly maxReadBytes?: number;
  /** Test hook: runs inside the transaction after the incidents are written, before the cursor. */
  readonly beforeCursorSave?: () => void;
}

export interface PollResult {
  readonly lines: number;
  readonly badLines: number;
  readonly opened: number[];
  readonly merged: number[];
  readonly closed: number[];
  readonly lostTrack: boolean;
}

export const DEFAULT_MAX_READ_BYTES = 4 * 1024 * 1024;

/** Parses log lines, keeping the valid ones; a bad line is counted, never fatal. */
export function parseLines(raw: readonly string[]): { lines: RequestLogLine[]; bad: number } {
  const lines: RequestLogLine[] = [];
  let bad = 0;
  for (const text of raw) {
    try {
      const parsed = requestLogLineSchema.safeParse(JSON.parse(text));
      if (parsed.success) lines.push(parsed.data);
      else bad += 1;
    } catch {
      bad += 1;
    }
  }
  return { lines, bad };
}

/** The busiest visitors first. */
function busiestVisitors(
  perVisitor: ReadonlyMap<string, { requests: number; limited: number }>,
): string[] {
  return [...perVisitor.entries()]
    .sort(
      (a, b) =>
        b[1].requests + b[1].limited - (a[1].requests + a[1].limited) || a[0].localeCompare(b[0]),
    )
    .map(([id]) => id);
}

/**
 * Sentinel: plain code, no AI. Reads new request-log lines, counts them per visitor and address,
 * and raises or updates incidents. The reading position, the counts and the incidents are
 * committed in one transaction, so after a crash no line is counted twice or skipped.
 */
export class Sentinel {
  private readonly now: () => number;

  constructor(
    private readonly db: Db,
    private readonly options: SentinelOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  poll(): PollResult {
    const t = this.options.thresholds;
    const cursor = loadCursor(this.db, LIVE_LOG);
    const read = readNewLines(
      this.options.logDir,
      cursor,
      this.options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
    );
    const empty: PollResult = {
      lines: 0,
      badLines: 0,
      opened: [],
      merged: [],
      closed: [],
      lostTrack: read.lostTrack,
    };
    const next = read.cursor;
    if (next === undefined) return empty;
    const unchanged = cursor?.inode === next.inode && cursor.offset === next.offset;
    if (unchanged) return empty;

    const { lines, bad } = parseLines(read.lines);
    const rows = aggregate(lines, t.bucketMs, t.decoyPaths);
    const nowMs = this.now();
    const logEndMs = lines.reduce((max, line) => Math.max(max, Date.parse(line.ts)), 0);
    const fromMs = bucketStart(logEndMs, t.bucketMs) - t.windowMs + t.bucketMs;

    return inTransaction(this.db, () => {
      insertWindows(this.db, rows, nowMs);
      const opened: number[] = [];
      const merged: number[] = [];
      const subjects = new Map<string, { kind: SubjectKind; subject: string; address: string }>();
      for (const row of rows)
        subjects.set(`${row.subjectKind}|${row.subject}`, {
          kind: row.subjectKind,
          subject: row.subject,
          address: row.address,
        });
      for (const { kind, subject, address } of subjects.values()) {
        const totals = sumWindow(this.db, kind, subject, fromMs);
        const perVisitor =
          kind === "visitor"
            ? new Map([[subject, totals]])
            : sumVisitorsAt(this.db, address, fromMs);
        const signals = computeSignals(kind, totals, perVisitor, t);
        const triggers = detectTriggers(kind, signals, t);
        if (triggers.length === 0) continue;
        const result = upsertIncident(
          this.db,
          {
            subjectKind: kind,
            subject,
            address,
            triggers,
            signals,
            visitorIds: busiestVisitors(perVisitor),
            summary: summarizeEvidence(kind, signals, triggers),
            seenMs: logEndMs,
          },
          t.maxVisitorIds,
          nowMs,
        );
        (result.kind === "opened" ? opened : merged).push(result.id);
      }
      this.options.beforeCursorSave?.();
      saveCursor(this.db, LIVE_LOG, next, nowMs);
      const closed =
        lines.length > 0 ? closeQuietIncidents(this.db, logEndMs - t.closeAfterMs, nowMs) : [];
      return {
        lines: lines.length,
        badLines: bad,
        opened,
        merged,
        closed,
        lostTrack: read.lostTrack,
      };
    });
  }
}
