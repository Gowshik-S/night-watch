import { requestLogLineSchema, type RequestLogLine } from "@night-watch/shared";
import type { SentinelThresholds } from "../config/thresholds.js";
import { loadBootMaxima, loadCursor, saveBootMaxima, saveCursor } from "../db/cursor.js";
import { inTransaction, type Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";
import { closeQuietIncidents, upsertIncident } from "../db/incidents.js";
import { insertWindows, pruneWindows, sumVisitorsAt, sumWindow } from "../db/windows.js";
import { aggregate, bucketStart, type SubjectKind, type WindowRow } from "./aggregate.js";
import { decoyHits } from "./decoy-events.js";
import { detectTriggers } from "./detect.js";
import { summarizeEvidence } from "./evidence.js";
import { computeSignals, visitorProfiles } from "./signals.js";
import { LOG_CURSOR_KEY, readNewLines } from "./tail.js";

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
  /** Lines skipped because their (boot_id, seq) was already counted. */
  readonly duplicateLines: number;
  readonly opened: number[];
  readonly merged: number[];
  readonly closed: number[];
  readonly lostTrack: boolean;
  /** traffic_windows rows deleted because they were older than the retention. */
  readonly pruned: number;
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

/**
 * Drops lines whose (boot_id, seq) was already counted: `maxima` holds the highest seq seen per
 * boot. Returns the new lines in log order, how many were dropped, and the raised maxima. Pure.
 */
export function dropDuplicates(
  lines: readonly RequestLogLine[],
  maxima: ReadonlyMap<string, number>,
): { fresh: RequestLogLine[]; duplicates: number; maxima: Map<string, number> } {
  const seen = new Map(maxima);
  const fresh: RequestLogLine[] = [];
  for (const line of lines) {
    const max = seen.get(line.boot_id);
    if (max !== undefined && line.seq <= max) continue;
    seen.set(line.boot_id, line.seq);
    fresh.push(line);
  }
  return { fresh, duplicates: lines.length - fresh.length, maxima: seen };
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
 * The buckets at which a batch is judged: the window ending at the batch's last bucket, and before
 * it one window ending every half window back to the batch's first bucket. A live poll covers a few
 * seconds and gets one; a backlog after a pause gets two per window of log time, so an attack early
 * in the backlog is still seen, and a burst up to half a window long falls whole into one of them.
 * Returned oldest first. Pure.
 */
export function evaluationEnds(
  firstBucketMs: number,
  lastBucketMs: number,
  windowMs: number,
  bucketMs: number,
): number[] {
  const step = Math.max(bucketMs, bucketStart(windowMs / 2, bucketMs));
  const ends: number[] = [];
  for (let end = lastBucketMs; end >= firstBucketMs; end -= step) ends.push(end);
  return ends.reverse();
}

interface Subject {
  readonly kind: SubjectKind;
  readonly subject: string;
  readonly address: string;
}

/** The subjects with counts in buckets from `fromMs` to `toMs`. */
function subjectsIn(rows: readonly WindowRow[], fromMs: number, toMs: number): Subject[] {
  const subjects = new Map<string, Subject>();
  for (const row of rows)
    if (row.windowStartMs >= fromMs && row.windowStartMs <= toMs)
      subjects.set(`${row.subjectKind}|${row.subject}`, {
        kind: row.subjectKind,
        subject: row.subject,
        address: row.address,
      });
  return [...subjects.values()];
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
    const cursor = loadCursor(this.db, LOG_CURSOR_KEY);
    const read = readNewLines(
      this.options.logDir,
      cursor,
      this.options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
    );
    const empty: PollResult = {
      lines: 0,
      badLines: 0,
      duplicateLines: 0,
      opened: [],
      merged: [],
      closed: [],
      lostTrack: read.lostTrack,
      pruned: 0,
    };
    const next = read.cursor;
    if (next === undefined) return empty;
    const unchanged = cursor?.segment === next.segment && cursor.offset === next.offset;
    if (unchanged) return empty;

    const parsed = parseLines(read.lines);
    const bad = parsed.bad;
    const deduped = dropDuplicates(
      parsed.lines,
      loadBootMaxima(
        this.db,
        parsed.lines.map((l) => l.boot_id),
      ),
    );
    const lines = deduped.fresh;
    const rows = aggregate(lines, t.bucketMs, t.decoyPaths);
    const nowMs = this.now();
    const logEndMs = lines.reduce((max, line) => Math.max(max, Date.parse(line.ts)), 0);

    return inTransaction(this.db, () => {
      insertWindows(this.db, rows, nowMs);
      // In the cursor's transaction, so each decoy hit is recorded once, also after a crash.
      for (const hit of decoyHits(lines, new Set(t.decoyPaths)))
        appendEvent(this.db, { type: "decoy_hit", data: { ...hit } }, nowMs);
      const opened: number[] = [];
      const merged = new Set<number>();
      for (const result of this.evaluate(rows, logEndMs, nowMs))
        if (result.kind === "opened") opened.push(result.id);
        else if (!opened.includes(result.id)) merged.add(result.id);
      this.options.beforeCursorSave?.();
      saveCursor(this.db, LOG_CURSOR_KEY, next, nowMs);
      saveBootMaxima(this.db, deduped.maxima, nowMs);
      const closed =
        lines.length > 0 ? closeQuietIncidents(this.db, logEndMs - t.closeAfterMs, nowMs) : [];
      const pruned = lines.length > 0 ? this.prune(logEndMs - t.windowRetentionMs, nowMs) : 0;
      return {
        lines: lines.length,
        badLines: bad,
        duplicateLines: deduped.duplicates,
        opened,
        merged: [...merged],
        closed,
        lostTrack: read.lostTrack,
        pruned,
      };
    });
  }

  /** Judges every subject with new counts, window by window (see `evaluationEnds`). */
  private evaluate(
    rows: readonly WindowRow[],
    logEndMs: number,
    nowMs: number,
  ): { kind: "opened" | "merged"; id: number }[] {
    const t = this.options.thresholds;
    if (rows.length === 0) return [];
    let first = Number.POSITIVE_INFINITY;
    let last = 0;
    for (const row of rows) {
      first = Math.min(first, row.windowStartMs);
      last = Math.max(last, row.windowStartMs);
    }
    const results: { kind: "opened" | "merged"; id: number }[] = [];
    const ends = evaluationEnds(first, last, t.windowMs, t.bucketMs);
    for (const end of ends) {
      const fromMs = end - t.windowMs + t.bucketMs;
      const seenMs = Math.min(logEndMs, end + t.bucketMs - 1);
      for (const { kind, subject, address } of subjectsIn(rows, fromMs, end)) {
        const totals = sumWindow(this.db, kind, subject, fromMs, end);
        const perVisitor =
          kind === "visitor"
            ? new Map([[subject, totals]])
            : sumVisitorsAt(this.db, address, fromMs, end);
        const signals = computeSignals(kind, totals, perVisitor, t);
        const triggers = detectTriggers(kind, signals, t);
        if (triggers.length === 0) continue;
        const evidence = {
          subjectKind: kind,
          subject,
          address,
          triggers,
          signals,
          visitorIds: busiestVisitors(perVisitor),
          visitorProfiles: visitorProfiles(perVisitor, t, t.maxVisitorIds),
          summary: summarizeEvidence(kind, signals, triggers),
          seenMs,
        };
        results.push(upsertIncident(this.db, evidence, t.maxVisitorIds, nowMs));
      }
    }
    return results;
  }

  /** Deletes traffic_windows rows older than the retention, and records how many. */
  private prune(beforeMs: number, nowMs: number): number {
    const pruned = pruneWindows(this.db, beforeMs);
    if (pruned > 0)
      appendEvent(
        this.db,
        { type: "windows_pruned", data: { rows: pruned, before_ms: beforeMs } },
        nowMs,
      );
    return pruned;
  }
}
