import { existsSync } from "node:fs";
import type { ModelProvider } from "@future-agi/omega-core";
import { shiftNight } from "@night-watch/shared";
import type { Db } from "../db/database.js";
import type { Logger } from "../loop.js";
import type { ReportConfig } from "./config.js";
import {
  DiscordChannel,
  EmailNotConfiguredChannel,
  GraphMailChannel,
  needsDelivery,
  type DeliveryChannel,
  type DeliveryOutcome,
  type GraphMailOptions,
} from "./delivery.js";
import type { EmailConfig } from "./email-config.js";
import { generateMorningReport, redeliverReport, reportPaths } from "./generate.js";
import { nightEndMs, nightIdFor, nightWindow, type NightWindow } from "./night.js";
import { lastWaveEndedMs, readTruth, TRUTH_FILE, type TruthData } from "./truth.js";

/** The delivery channels the configuration turns on (the file is always written). */
export function reportChannels(config: ReportConfig): DeliveryChannel[] {
  const channels: DeliveryChannel[] = [];
  if (config.webhookUrl !== undefined) channels.push(new DiscordChannel(config.webhookUrl));
  if (config.email !== undefined) channels.push(emailChannel(config.email));
  return channels;
}

/** Email through Microsoft Graph, or a channel that is skipped while Graph isn't configured. */
export function emailChannel(email: EmailConfig, options?: GraphMailOptions): DeliveryChannel {
  return email.missing.length === 0
    ? new GraphMailChannel(email, options)
    : new EmailNotConfiguredChannel(email.to, email.missing);
}

type TriggerConfig = Pick<ReportConfig, "nightEnd" | "quietMs" | "night" | "maxWaveMs">;

/**
 * Why `nightId` is over at `nowMs`, or undefined while it isn't: its window has passed, the
 * configured end time has passed, or the traffic truth file shows the night's waves ended and a
 * quiet period has gone by. Pure.
 */
export function nightOverReason(
  nowMs: number,
  nightId: string,
  config: TriggerConfig,
  truth: TruthData | undefined,
): string | undefined {
  const window = nightWindow(nightId, config.night);
  if (nowMs >= window.endMs) return "the night is over (its cutoff has passed)";
  if (config.nightEnd !== undefined) {
    const end = nightEndMs(window, config.nightEnd);
    if (end !== undefined && nowMs >= end)
      return `the night ended at ${config.nightEnd} ${config.night.timeZone}`;
  }
  const last =
    truth === undefined ? undefined : lastWaveEndedMs(truth, window, nowMs, config.maxWaveMs);
  if (last !== undefined && nowMs >= last + config.quietMs)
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

/** True when anything but the report itself happened during the night (so it is worth a report). */
export function nightHadActivity(db: Db, window: NightWindow): boolean {
  return (
    db
      .prepare(
        `SELECT 1 AS ok FROM events WHERE created_at_ms >= ? AND created_at_ms < ?
           AND type NOT LIKE 'report%' AND NOT (type = 'model_call' AND json_extract(data, '$.agent') = 'reporter')
         LIMIT 1`,
      )
      .get(window.startMs, window.endMs) !== undefined
  );
}

/** How many nights before the current one the watcher looks back for a missing report. */
export const LOOKBACK_NIGHTS = 3;

/** The nights to check, oldest first: a fixed night (`NW_NIGHT_ID` as a date), or recent ones. */
export function candidateNights(nowMs: number, config: TriggerConfig, fixed?: string): string[] {
  if (fixed !== undefined) return [fixed];
  const current = nightIdFor(nowMs, config.night);
  return Array.from({ length: LOOKBACK_NIGHTS + 1 }, (_, i) =>
    shiftNight(current, i - LOOKBACK_NIGHTS),
  );
}

/**
 * A start-up warning when the report can only be written at the cutoff: no end time and no truth
 * file to show the traffic stopped. Undefined when an earlier trigger is possible.
 */
export function triggerWarning(config: ReportConfig): string | undefined {
  if (config.nightEnd !== undefined) return undefined;
  if (config.truthDir === undefined)
    return `no early morning-report trigger: NW_NIGHT_END and NW_TRUTH_DIR are both unset, so each night's report waits until its cutoff (${config.night.cutoff} ${config.night.timeZone})`;
  if (!existsSync(`${config.truthDir}/${TRUTH_FILE}`))
    return `no traffic truth file at ${config.truthDir}/${TRUTH_FILE} yet and NW_NIGHT_END is unset: until it appears, the report waits until the cutoff (${config.night.cutoff} ${config.night.timeZone})`;
  return undefined;
}

export interface WatcherOptions {
  readonly db: Db;
  readonly config: ReportConfig;
  readonly provider: ModelProvider | undefined;
  readonly disabledReason: string | undefined;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly channels?: readonly DeliveryChannel[];
  /** Report only this night (`NW_NIGHT_ID` when it is a date). */
  readonly fixedNight?: string | undefined;
}

const outcomes = (deliveries: readonly DeliveryOutcome[]) =>
  deliveries.map((d) => `${d.channel}:${d.status}`);

/**
 * Writes the morning report automatically once a night is over (once per night), catches up on
 * recent nights that had activity but no report, and retries deliveries that failed, never
 * happened or were left uncertain.
 */
export class NightEndWatcher {
  private running: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => number;
  private readonly abort = new AbortController();
  private readonly channels: readonly DeliveryChannel[];

  constructor(private readonly options: WatcherOptions) {
    this.now = options.now ?? Date.now;
    this.channels = options.channels ?? reportChannels(options.config);
  }

  /** Checks once; resolves to the nights it wrote a report for. */
  async check(): Promise<string[]> {
    const nowMs = this.now();
    const reported: string[] = [];
    for (const nightId of candidateNights(nowMs, this.options.config, this.options.fixedNight)) {
      if (this.abort.signal.aborted) break;
      if (await this.checkNight(nightId, nowMs)) reported.push(nightId);
    }
    return reported;
  }

  private async checkNight(nightId: string, nowMs: number): Promise<boolean> {
    const { db, config, logger } = this.options;
    const signal = this.abort.signal;
    if (reportWritten(db, nightId) && existsSync(reportPaths(config.runsDir, nightId).reportPath)) {
      const pending = this.channels.filter((c) => needsDelivery(db, nightId, c, nowMs));
      if (pending.length === 0) return false;
      logger.info("retrying the morning report's delivery", {
        night: nightId,
        channels: pending.map((c) => c.name),
      });
      const deliveries = await redeliverReport({
        db,
        nightId,
        runsDir: config.runsDir,
        channels: pending,
        now: this.now,
        signal,
      });
      logger.info("morning report delivery retried", {
        night: nightId,
        deliveries: outcomes(deliveries ?? []),
      });
      return false;
    }
    const window = nightWindow(nightId, config.night);
    if (nowMs >= window.endMs && !nightHadActivity(db, window)) return false;
    const reason = nightOverReason(nowMs, nightId, config, readTruth(config.truthDir));
    if (reason === undefined) return false;
    logger.info("night over: writing the morning report", { night: nightId, reason });
    const report = await generateMorningReport({
      db,
      nightId,
      rules: config.night,
      runsDir: config.runsDir,
      truthDir: config.truthDir,
      provider: this.options.provider,
      disabledReason: this.options.disabledReason,
      maxModelCalls: config.maxModelCalls,
      channels: this.channels,
      now: this.now,
      signal,
    });
    logger.info("morning report written", {
      night: nightId,
      path: report.reportPath,
      writer: report.writer.kind,
      deliveries: outcomes(report.deliveries),
    });
    return true;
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

  /**
   * Stops checking. A send in progress is aborted: one with a request on its way stays "starting"
   * (uncertain, retried later with a duplicate note), one between tries is recorded as failed. So
   * the stop finishes well inside the agents' stop grace period.
   */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.abort.abort();
    await this.running;
  }
}
