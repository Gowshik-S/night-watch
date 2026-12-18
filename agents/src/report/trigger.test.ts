import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendEvent, listEvents } from "../db/events.js";
import { buildFixtureNight, FIXTURE_NIGHT, MIN, T0 } from "../testing/report-fixture.js";
import { cleanTempDirs, tempDir, testDb } from "../testing/support.js";
import { readReportConfig, type ReportConfig } from "./config.js";
import { deliveryRow, FAILED_RETRY_MS, type DeliveryChannel } from "./delivery.js";
import { generateMorningReport, reportPaths } from "./generate.js";
import { nightWindow } from "./night.js";
import {
  candidateNights,
  LOOKBACK_NIGHTS,
  nightHadActivity,
  NightEndWatcher,
  triggerWarning,
} from "./trigger.js";
import { TRUTH_FILE } from "./truth.js";

afterEach(() => {
  vi.useRealTimers();
  cleanTempDirs();
});

const DAY = 24 * 60 * MIN;

const config = (overrides: Partial<ReportConfig> = {}): ReportConfig => ({
  ...readReportConfig({}),
  runsDir: tempDir("nw-runs-"),
  ...overrides,
});

function recorder() {
  const lines: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
  return {
    lines,
    logger: {
      info: (message: string, fields?: Record<string, unknown>) =>
        lines.push({ level: "info", message, ...(fields === undefined ? {} : { fields }) }),
      error: (message: string, fields?: Record<string, unknown>) =>
        lines.push({ level: "error", message, ...(fields === undefined ? {} : { fields }) }),
    },
  };
}

/** A channel that fails `failures` times, then succeeds. */
function flaky(failures: number): DeliveryChannel & { sends: number } {
  return {
    name: "test",
    sends: 0,
    send() {
      this.sends += 1;
      return this.sends <= failures ? Promise.reject(new Error("down")) : Promise.resolve("ok");
    },
  };
}

describe("catching up on missed nights", () => {
  it("writes the report for an earlier night that had activity but none", async () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const { logger } = recorder();
    // The agents only come back two days later, long after the fixture night ended.
    const watcher = new NightEndWatcher({
      db,
      config: config(),
      provider: undefined,
      disabledReason: undefined,
      logger,
      channels: [],
      now: () => T0 + 2 * DAY,
    });
    expect(await watcher.check()).toEqual([FIXTURE_NIGHT]);
    expect(await watcher.check()).toEqual([]);
  });

  it("leaves nights with no activity, or too long ago, alone", async () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const { logger } = recorder();
    const watcher = new NightEndWatcher({
      db,
      config: config(),
      provider: undefined,
      disabledReason: undefined,
      logger,
      channels: [],
      now: () => T0 + (LOOKBACK_NIGHTS + 1) * DAY,
    });
    expect(await watcher.check()).toEqual([]);
    const cfg = config();
    expect(nightHadActivity(db, nightWindow(FIXTURE_NIGHT, cfg.night))).toBe(true);
    expect(nightHadActivity(db, nightWindow("2026-12-10", cfg.night))).toBe(false);
  });

  it("checks recent nights oldest first, or only NW_NIGHT_ID's", () => {
    const cfg = config();
    expect(candidateNights(T0, cfg)).toEqual([
      "2026-12-14",
      "2026-12-15",
      "2026-12-16",
      "2026-12-17",
    ]);
    expect(candidateNights(T0, cfg, "2026-12-01")).toEqual(["2026-12-01"]);
  });

  it("reports only the fixed night when NW_NIGHT_ID is a date", async () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const { logger } = recorder();
    const watcher = new NightEndWatcher({
      db,
      config: config(),
      provider: undefined,
      disabledReason: undefined,
      logger,
      channels: [],
      now: () => T0 + 2 * DAY,
      fixedNight: "2026-12-16",
    });
    expect(await watcher.check()).toEqual([]);
  });
});

describe("retrying deliveries", () => {
  it("retries a failed delivery on a later check without rewriting the report", async () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const { logger, lines } = recorder();
    const channel = flaky(1);
    let now = T0 + DAY;
    const watcher = new NightEndWatcher({
      db,
      config: config(),
      provider: undefined,
      disabledReason: undefined,
      logger,
      channels: [channel],
      now: () => now,
    });
    expect(await watcher.check()).toEqual([FIXTURE_NIGHT]);
    expect(deliveryRow(db, FIXTURE_NIGHT, "test")?.status).toBe("failed");
    expect(await watcher.check()).toEqual([]);
    expect(channel.sends).toBe(1);
    now += FAILED_RETRY_MS;
    expect(await watcher.check()).toEqual([]);
    expect(channel.sends).toBe(2);
    expect(deliveryRow(db, FIXTURE_NIGHT, "test")?.status).toBe("sent");
    expect(listEvents(db, { type: "report_written" })).toHaveLength(1);
    expect(lines.map((l) => l.message)).toContain("morning report delivery retried");
  });

  it("delivers a report written just before a crash", async () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const cfg = config();
    // The report was written, then the process died before any delivery started.
    await generateMorningReport({
      db,
      nightId: FIXTURE_NIGHT,
      rules: cfg.night,
      runsDir: cfg.runsDir,
      maxModelCalls: 0,
      channels: [],
      now: () => T0 + DAY,
    });
    const channel = flaky(0);
    const { logger } = recorder();
    const watcher = new NightEndWatcher({
      db,
      config: cfg,
      provider: undefined,
      disabledReason: undefined,
      logger,
      channels: [channel],
      now: () => T0 + DAY + MIN,
    });
    expect(await watcher.check()).toEqual([]);
    expect(channel.sends).toBe(1);
    expect(deliveryRow(db, FIXTURE_NIGHT, "test")?.status).toBe("sent");
  });

  it("writes the report again when its file is gone", async () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const cfg = config();
    const options = {
      db,
      config: cfg,
      provider: undefined,
      disabledReason: undefined,
      logger: recorder().logger,
      channels: [],
      now: () => T0 + DAY,
    };
    expect(await new NightEndWatcher(options).check()).toEqual([FIXTURE_NIGHT]);
    rmSync(reportPaths(cfg.runsDir, FIXTURE_NIGHT).reportPath);
    expect(await new NightEndWatcher(options).check()).toEqual([FIXTURE_NIGHT]);
  });
});

describe("the watcher's timer", () => {
  it("checks on its interval and logs a failed check", async () => {
    vi.useFakeTimers();
    const { db } = testDb();
    buildFixtureNight(db);
    appendEvent(db, { type: "incident_opened", data: {} }, T0);
    const { logger, lines } = recorder();
    const watcher = new NightEndWatcher({
      db,
      config: config({ checkMs: 1_000 }),
      provider: undefined,
      disabledReason: undefined,
      logger,
      channels: [],
      now: () => {
        throw new Error("clock broke");
      },
    });
    watcher.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await watcher.stop();
    expect(lines).toContainEqual({
      level: "error",
      message: "morning report failed",
      fields: { error: "clock broke" },
    });
  });

  it("writes the report from the interval", async () => {
    vi.useFakeTimers();
    const { db } = testDb();
    buildFixtureNight(db);
    const { logger, lines } = recorder();
    const watcher = new NightEndWatcher({
      db,
      config: config({ checkMs: 1_000 }),
      provider: undefined,
      disabledReason: undefined,
      logger,
      channels: [],
      now: () => T0 + DAY,
    });
    watcher.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await watcher.stop();
    expect(lines.map((l) => l.message)).toContain("morning report written");
  });

  it("stops checking further nights once stopped", async () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const watcher = new NightEndWatcher({
      db,
      config: config(),
      provider: undefined,
      disabledReason: undefined,
      logger: recorder().logger,
      channels: [],
      now: () => T0 + DAY,
    });
    await watcher.stop();
    expect(await watcher.check()).toEqual([]);
  });
});

describe("start-up warning", () => {
  it("warns when only the cutoff can trigger the report", () => {
    expect(triggerWarning(config())).toMatch(/NW_NIGHT_END and NW_TRUTH_DIR are both unset/);
    expect(triggerWarning(config({ nightEnd: "06:00" }))).toBeUndefined();
    const truthDir = tempDir("nw-truth-");
    expect(triggerWarning(config({ truthDir }))).toMatch(/no traffic truth file/);
    writeFileSync(join(truthDir, TRUTH_FILE), "");
    expect(triggerWarning(config({ truthDir }))).toBeUndefined();
  });
});
