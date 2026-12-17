import type { ModelProvider } from "@future-agi/omega-core";
import type { Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";
import type { Logger } from "../loop.js";
import type { ReportConfig } from "./config.js";
import { DiscordChannel, EmailStubChannel, type DeliveryChannel } from "./delivery.js";
import { generateMorningReport } from "./generate.js";
import { nightEndMs, nightIdFor, nightWindow } from "./night.js";
import { lastWaveEndedMs, readTruth, type TruthData } from "./truth.js";

/** The delivery channels the configuration turns on (the file is always written). */
export function reportChannels(config: ReportConfig): DeliveryChannel[] {
  const channels: DeliveryChannel[] = [];
  if (config.webhookUrl !== undefined) channels.push(new DiscordChannel(config.webhookUrl));
  if (config.emailTo !== undefined) channels.push(new EmailStubChannel(config.emailTo));
  return channels;
}

/**
 * Why the night is over at `nowMs`, or undefined while it isn't: the configured end time has
 * passed, or the traffic truth file shows every wave ended and a quiet period has gone by. Pure.
 */
export function nightOverReason(
  nowMs: number,
  config: Pick<ReportConfig, "nightEnd" | "quietMs">,
  truth: TruthData | undefined,
): string | undefined {
  const window = nightWindow(nightIdFor(nowMs));
  if (config.nightEnd !== undefined) {
    const end = nightEndMs(window, config.nightEnd);
    if (end !== undefined && nowMs >= end) return `the night ended at ${config.nightEnd} UTC`;
  }
  const last = truth === undefined ? undefined : lastWaveEndedMs(truth);
  if (last !== undefined && last >= window.startMs && nowMs >= last + config.quietMs)
    return "the last traffic wave ended and it has been quiet since";
  return undefined;
}

/** True when a report was already written for the night (so an automatic run doesn't redo it). */
export function reportWritten(db: Db, nightId: string): boolean {
  return (
    db
      .prepare(
        "SELECT 1 AS ok FROM events WHERE type = 'report_written' AND json_extract(data, '$.night_id') = ? LIMIT 1",
      )
      .get(nightId) !== undefined
  );
}

/** Records that this process started working on the current night (several starts = a restart). */
export function markNightStarted(db: Db, nowMs: number): string {
  const nightId = nightIdFor(nowMs);
  appendEvent(db, { type: "night_started", data: { night_id: nightId, pid: process.pid } }, nowMs);
  return nightId;
}

export interface WatcherOptions {
  readonly db: Db;
  readonly config: ReportConfig;
  readonly provider: ModelProvider | undefined;
  readonly disabledReason: string | undefined;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly channels?: readonly DeliveryChannel[];
}

/** Writes the morning report automatically once the night is over (once per night). */
export class NightEndWatcher {
  private running: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => number;

  constructor(private readonly options: WatcherOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Checks once; resolves to the night id it reported, if any. */
  async check(): Promise<string | undefined> {
    const { db, config, logger } = this.options;
    const nowMs = this.now();
    const nightId = nightIdFor(nowMs);
    if (reportWritten(db, nightId)) return undefined;
    const reason = nightOverReason(nowMs, config, readTruth(config.truthDir));
    if (reason === undefined) return undefined;
    logger.info("night over: writing the morning report", { night: nightId, reason });
    const report = await generateMorningReport({
      db,
      nightId,
      runsDir: config.runsDir,
      truthDir: config.truthDir,
      provider: this.options.provider,
      disabledReason: this.options.disabledReason,
      maxModelCalls: config.maxModelCalls,
      channels: this.options.channels ?? reportChannels(config),
      now: this.now,
    });
    logger.info("morning report written", {
      night: nightId,
      path: report.reportPath,
      writer: report.writer.kind,
      deliveries: report.deliveries.map((d) => `${d.channel}:${d.status}`),
    });
    return nightId;
  }

  start(): void {
    this.timer = setInterval(() => {
      this.running ??= this.check()
        .then(() => undefined)
        .catch((error: unknown) => {
          this.options.logger.error("morning report failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.running = undefined;
        });
    }, this.options.config.checkMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }
}
