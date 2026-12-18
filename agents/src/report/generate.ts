import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import type { Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";
import { deliverOnce, type DeliveryChannel, type DeliveryOutcome } from "./delivery.js";
import { nightWindow } from "./night.js";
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
  readonly runsDir: string;
  readonly truthDir?: string | undefined;
  readonly provider?: ModelProvider | undefined;
  readonly disabledReason?: string | undefined;
  readonly maxModelCalls: number;
  /** Channels beyond the file, each sent at most once per night. */
  readonly channels?: readonly DeliveryChannel[];
  readonly now?: () => number;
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

/**
 * Builds the night's summary, has the Reporter (or the template) write it up, writes
 * `runs/<night>/morning-report.md` and `summary.json` (overwritten each time) and delivers it
 * through the other channels at most once each. Safe to run twice.
 */
export async function generateMorningReport(options: GenerateOptions): Promise<GeneratedReport> {
  const now = options.now ?? Date.now;
  const window = nightWindow(options.nightId);
  const records = readNightRecords(options.db, window);
  const summary = buildNightSummary(records, readTruth(options.truthDir), now());
  const { text, writer } = await writeReportText(summary, {
    db: options.db,
    provider: options.provider,
    disabledReason: options.disabledReason,
    maxCalls: options.maxModelCalls,
    now,
  });
  const markdown = renderMarkdown(summary, text, writer);
  const dir = join(options.runsDir, options.nightId);
  mkdirSync(dir, { recursive: true });
  const reportPath = join(dir, REPORT_FILE);
  const summaryPath = join(dir, SUMMARY_FILE);
  writeAtomic(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  writeAtomic(reportPath, markdown);
  const sha256 = createHash("sha256").update(markdown).digest("hex");
  appendEvent(
    options.db,
    {
      type: "report_written",
      data: {
        night_id: options.nightId,
        path: reportPath,
        writer: writer.kind,
        report_sha256: sha256,
        blocked_requests: summary.cost_saved.blocked_requests,
        trapped_requests: summary.cost_saved.trapped_requests,
        compute_seconds_saved: summary.cost_saved.compute_seconds,
        megabytes_saved: summary.cost_saved.megabytes,
      },
    },
    now(),
  );
  const rendered = {
    nightId: options.nightId,
    headline: text.headline,
    markdown,
    summary,
    reportPath,
    sha256,
  };
  const deliveries: DeliveryOutcome[] = [];
  for (const channel of options.channels ?? [])
    deliveries.push(await deliverOnce(options.db, channel, rendered, now));
  return { reportPath, summaryPath, summary, markdown, writer, deliveries };
}
