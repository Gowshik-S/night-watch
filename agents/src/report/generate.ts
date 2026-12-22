import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import type { Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";
import {
  deliverOnce,
  type DeliveryChannel,
  type DeliveryOutcome,
  type RenderedReport,
} from "./delivery.js";
import { readNightShiftLines, syncNightShiftLog } from "../night-shift/writer.js";
import { nightWindow, type NightRules, type NightWindow } from "./night.js";
import { readNightRecords } from "./records.js";
import { writeReportText } from "./reporter-agent.js";
import { buildNightSummary, type NightSummary } from "./summary.js";
import { renderMarkdown, type Writer } from "./template.js";
import { readTruth } from "./truth.js";

export const REPORT_FILE = "morning-report.md";
export const SUMMARY_FILE = "summary.json";

export interface GenerateOptions {
  readonly db: Db;
  readonly nightId: string;
  /** Time zone and cutoff of a night (`NW_TIMEZONE`, `NW_NIGHT_CUTOFF`). */
  readonly rules: NightRules;
  readonly runsDir: string;
  readonly truthDir?: string | undefined;
  readonly provider?: ModelProvider | undefined;
  readonly disabledReason?: string | undefined;
  readonly maxModelCalls: number;
  /** Channels beyond the file, each sent at most once per night. */
  readonly channels?: readonly DeliveryChannel[];
  readonly now?: () => number;
  /** Shutdown: the model call and any send stop cleanly. */
  readonly signal?: AbortSignal | undefined;
  /** Send again through channels that already have this night (`npm run report -- --resend`). */
  readonly resend?: boolean;
}

export interface GeneratedReport {
  readonly reportPath: string;
  readonly summaryPath: string;
  readonly summary: NightSummary;
  readonly markdown: string;
  readonly writer: Writer;
  readonly deliveries: readonly DeliveryOutcome[];
}

/** Writes a file in one step (temp file, then rename), so a crash never leaves half a report. */
export function writeAtomic(path: string, text: string): void {
  const temp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, path);
}

export function reportPaths(runsDir: string, nightId: string) {
  const dir = join(runsDir, nightId);
  return { dir, reportPath: join(dir, REPORT_FILE), summaryPath: join(dir, SUMMARY_FILE) };
}

/** A night-shift line about the report itself (`HH:MM  report  ...`). */
const REPORT_LINE = /^\d{2}:\d{2} {2}report\s/;

/**
 * The night-shift log for the top of the report: brought up to date first (best effort: a busy or
 * failed sync still shows what the file already holds). The report's own lines (written, sent)
 * are left out, so writing the report again gives the same text.
 */
export function nightShiftLines(db: Db, dir: string, window: NightWindow): string[] {
  try {
    syncNightShiftLog(db, {
      dir,
      window: { startMs: window.startMs, endMs: window.endMs },
      timeZone: window.rules.timeZone,
    });
  } catch {
    // The file as it is.
  }
  return readNightShiftLines(dir).filter((line) => !REPORT_LINE.test(line));
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

async function deliverAll(
  db: Db,
  channels: readonly DeliveryChannel[],
  report: RenderedReport,
  now: () => number,
  signal: AbortSignal | undefined,
  force = false,
): Promise<DeliveryOutcome[]> {
  const deliveries: DeliveryOutcome[] = [];
  for (const channel of channels)
    deliveries.push(await deliverOnce(db, channel, report, now, { signal, force }));
  return deliveries;
}

/**
 * Builds the night's summary, has the Reporter (or the template) write it up, writes
 * `runs/<night>/morning-report.md` and `summary.json` (overwritten each time), records
 * `report_written` only once both files are in place, and delivers it through the other channels
 * at most once each. Safe to run twice.
 */
export async function generateMorningReport(options: GenerateOptions): Promise<GeneratedReport> {
  const now = options.now ?? Date.now;
  const window = nightWindow(options.nightId, options.rules);
  const records = readNightRecords(options.db, window);
  const summary = buildNightSummary(records, readTruth(options.truthDir), now());
  const { text, writer } = await writeReportText(summary, {
    db: options.db,
    provider: options.provider,
    disabledReason: options.disabledReason,
    maxCalls: options.maxModelCalls,
    now,
    signal: options.signal,
  });
  const { dir, reportPath, summaryPath } = reportPaths(options.runsDir, options.nightId);
  mkdirSync(dir, { recursive: true });
  const markdown = renderMarkdown(summary, text, writer, nightShiftLines(options.db, dir, window));
  writeAtomic(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  writeAtomic(reportPath, markdown);
  const hash = sha256(markdown);
  appendEvent(
    options.db,
    {
      type: "report_written",
      data: {
        night_id: options.nightId,
        path: reportPath,
        writer: writer.kind,
        report_sha256: hash,
        blocked_requests: summary.cost_saved.blocked_requests,
        trapped_requests: summary.cost_saved.trapped_requests,
        compute_seconds_saved: summary.cost_saved.compute_seconds,
        megabytes_saved: summary.cost_saved.megabytes,
      },
    },
    now(),
  );
  const rendered: RenderedReport = {
    nightId: options.nightId,
    headline: headlineOf(markdown),
    markdown,
    summary,
    reportPath,
    sha256: hash,
  };
  const deliveries = await deliverAll(
    options.db,
    options.channels ?? [],
    rendered,
    now,
    options.signal,
    options.resend === true,
  );
  return { reportPath, summaryPath, summary, markdown, writer, deliveries };
}

/** The headline line of a written report (`**...**`). */
export function headlineOf(markdown: string): string {
  return /^\*\*(.+)\*\*$/m.exec(markdown)?.[1] ?? "";
}

export interface RedeliverOptions {
  readonly db: Db;
  readonly nightId: string;
  readonly runsDir: string;
  readonly channels: readonly DeliveryChannel[];
  readonly now?: () => number;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Delivers an already written report again from its files (no new summary, no model call), for
 * deliveries that failed, never happened (a crash after the file was written) or were left
 * uncertain. Undefined when the files are missing.
 */
export async function redeliverReport(
  options: RedeliverOptions,
): Promise<DeliveryOutcome[] | undefined> {
  const { reportPath, summaryPath } = reportPaths(options.runsDir, options.nightId);
  if (!existsSync(reportPath) || !existsSync(summaryPath)) return undefined;
  const markdown = readFileSync(reportPath, "utf8");
  const summary = JSON.parse(readFileSync(summaryPath, "utf8")) as NightSummary;
  const rendered: RenderedReport = {
    nightId: options.nightId,
    headline: headlineOf(markdown),
    markdown,
    summary,
    reportPath,
    sha256: sha256(markdown),
  };
  return deliverAll(
    options.db,
    options.channels,
    rendered,
    options.now ?? Date.now,
    options.signal,
  );
}
