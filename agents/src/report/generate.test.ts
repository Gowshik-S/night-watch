import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listEvents } from "../db/events.js";
import {
  buildFixtureNight,
  FIXTURE_NIGHT,
  fixtureTruth,
  MIN,
  T0,
} from "../testing/report-fixture.js";
import { cleanTempDirs, tempDir, testDb } from "../testing/support.js";
import { reportCli } from "./cli.js";
import type { ReportConfig } from "./config.js";
import { readReportConfig } from "./config.js";
import type { DeliveryChannel } from "./delivery.js";
import { generateMorningReport } from "./generate.js";
import { NightEndWatcher, nightOverReason, reportChannels, reportWritten } from "./trigger.js";
import { parseTruth, TRUTH_FILE } from "./truth.js";

afterEach(cleanTempDirs);

const NOW = T0 + 300 * MIN;

function counting(): DeliveryChannel & { sends: number } {
  return {
    name: "test",
    sends: 0,
    send() {
      this.sends += 1;
      return Promise.resolve("ok");
    },
  };
}

describe("generateMorningReport", () => {
  it("writes the report and summary, and a re-run overwrites them without resending", async () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const runsDir = tempDir("nw-runs-");
    const truthDir = tempDir("nw-truth-");
    writeFileSync(join(truthDir, TRUTH_FILE), fixtureTruth());
    const channel = counting();
    const options = {
      db,
      nightId: FIXTURE_NIGHT,
      runsDir,
      truthDir,
      maxModelCalls: 2,
      channels: [channel],
      now: () => NOW,
    };
    const first = await generateMorningReport(options);
    const markdown = readFileSync(join(runsDir, FIXTURE_NIGHT, "morning-report.md"), "utf8");
    const second = await generateMorningReport(options);
    expect(readFileSync(first.reportPath, "utf8")).toBe(markdown);
    expect(second.markdown).toBe(first.markdown);
    expect(channel.sends).toBe(1);
    expect(second.deliveries).toEqual([{ channel: "test", status: "already_sent", detail: "ok" }]);
    expect(JSON.parse(readFileSync(first.summaryPath, "utf8"))).toMatchObject({
      night_id: FIXTURE_NIGHT,
    });
    expect(listEvents(db, { type: "report_written" })).toHaveLength(2);
    // The payload the dashboard's event map reads (night_id, path), plus the saved-work estimate.
    expect(listEvents(db, { type: "report_written" })[0]?.data).toMatchObject({
      night_id: FIXTURE_NIGHT,
      path: first.reportPath,
      blocked_requests: 400,
      trapped_requests: 0,
    });
    expect(listEvents(db, { type: "report_delivered" }).map((e) => e.data)).toEqual([
      { night_id: FIXTURE_NIGHT, channel: "test", ok: true, detail: "ok" },
    ]);

    expect(first.writer).toEqual({ kind: "template", reason: "no model configured" });
    expect(markdown).toContain("# Good morning. Here's last night.");
    expect(markdown).toContain("## What went wrong");
    expect(markdown).toContain(
      "I slowed down 3 real visitor(s) (student-rush) for up to 40 s in incident #2.",
    );
    expect(markdown).toContain("Estimate: 400 requests turned away");
    expect(markdown).toContain("| 02:20 | #2 | 203.0.113.x |");
    expect(markdown).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
    expect(markdown).not.toContain("<script>");
  });

  it("writes a short quiet-night report for an empty night", async () => {
    const { db } = testDb();
    const result = await generateMorningReport({
      db,
      nightId: "2026-01-01",
      runsDir: tempDir(),
      maxModelCalls: 0,
    });
    expect(result.markdown).toContain("A quiet night: nothing looked wrong and nothing needs you.");
    expect(result.markdown).toContain("No incidents.");
  });
});

const config = (overrides: Partial<ReportConfig> = {}): ReportConfig => ({
  ...readReportConfig({}),
  runsDir: tempDir("nw-runs-"),
  ...overrides,
});

describe("the night-end trigger", () => {
  it("fires at the configured end time", () => {
    const at = (iso: string) =>
      nightOverReason(Date.parse(iso), { nightEnd: "06:00", quietMs: 0 }, undefined);
    expect(at("2026-12-18T05:59:00Z")).toBeUndefined();
    expect(at("2026-12-18T06:00:00Z")).toBe("the night ended at 06:00 UTC");
    expect(nightOverReason(T0, { nightEnd: undefined, quietMs: 0 }, undefined)).toBeUndefined();
  });

  it("fires after the last wave in the truth file plus a quiet period", () => {
    const truth = parseTruth(fixtureTruth());
    const lastEnd = T0 + 110 * MIN;
    const cfg = { nightEnd: undefined, quietMs: 10 * MIN };
    expect(nightOverReason(lastEnd + 5 * MIN, cfg, truth)).toBeUndefined();
    expect(nightOverReason(lastEnd + 10 * MIN, cfg, truth)).toMatch(/quiet/);
    const running = parseTruth(
      `${fixtureTruth()}\n${JSON.stringify({ event: "started", run_id: "run-1", wave_id: "w-late", pattern: "quiet", started_at: new Date(T0).toISOString(), address: "net-z", expected_verdict: "normal" })}`,
    );
    expect(nightOverReason(lastEnd + 60 * MIN, cfg, running)).toBeUndefined();
  });

  it("writes the report once per night, even across restarts", async () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const logs: string[] = [];
    const logger = { info: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
    const channel = counting();
    const options = {
      db,
      config: config({ nightEnd: "06:00" }),
      provider: undefined,
      disabledReason: undefined,
      logger,
      channels: [channel],
    };
    const early = new NightEndWatcher({
      ...options,
      now: () => Date.parse("2026-12-18T05:00:00Z"),
    });
    expect(await early.check()).toBeUndefined();
    const watcher = new NightEndWatcher({
      ...options,
      now: () => Date.parse("2026-12-18T06:01:00Z"),
    });
    expect(await watcher.check()).toBe(FIXTURE_NIGHT);
    expect(reportWritten(db, FIXTURE_NIGHT)).toBe(true);
    const restarted = new NightEndWatcher({
      ...options,
      now: () => Date.parse("2026-12-18T06:02:00Z"),
    });
    expect(await restarted.check()).toBeUndefined();
    expect(channel.sends).toBe(1);
    expect(logs).toContain("morning report written");
    restarted.start();
    await restarted.stop();
  });

  it("turns channels on from the configuration", () => {
    expect(reportChannels(config()).map((c) => c.name)).toEqual([]);
    expect(
      reportChannels(
        config({
          webhookUrl: "https://discord.example/api/webhooks/1/t",
          emailTo: "owner@example.com",
        }),
      ).map((c) => c.name),
    ).toEqual(["discord", "email"]);
  });

  it("reads its settings from the environment", () => {
    expect(
      readReportConfig({ NW_NIGHT_END: "06:30", NW_REPORT_MODEL_CALLS: "0", NW_TRUTH_DIR: " " }),
    ).toMatchObject({
      nightEnd: "06:30",
      maxModelCalls: 0,
      truthDir: undefined,
      runsDir: "runs",
    });
    expect(() =>
      readReportConfig({ NW_REPORT_WEBHOOK_URL: "http://insecure.example/hook" }),
    ).toThrow();
    expect(() => readReportConfig({ NW_NIGHT_END: "6am" })).toThrow();
  });
});

describe("npm run report", () => {
  it("writes the report for a given night", async () => {
    const dir = tempDir("nw-cli-");
    const dbPath = join(dir, "night-watch.db");
    const runsDir = join(dir, "runs");
    mkdirSync(runsDir);
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    const env = { NW_DB_PATH: dbPath, NW_RUNS_DIR: runsDir };
    expect(
      await reportCli(["--night", FIXTURE_NIGHT, "--no-model", "--no-deliver"], env, io, () => NOW),
    ).toBe(0);
    expect(existsSync(join(runsDir, FIXTURE_NIGHT, "morning-report.md"))).toBe(true);
    expect(out[0]).toContain("(template)");
    expect(await reportCli([], env, io, () => NOW)).toBe(0);
    expect(await reportCli(["--night", "yesterday"], env, io)).toBe(2);
    expect(await reportCli(["--bogus"], env, io)).toBe(2);
  });

  it("exits 1 when a delivery fails", async () => {
    const dir = tempDir("nw-cli-");
    const io = { out: () => undefined, err: () => undefined };
    const env = {
      NW_DB_PATH: join(dir, "db.sqlite"),
      NW_RUNS_DIR: join(dir, "runs"),
      NW_REPORT_EMAIL_TO: "owner@example.com",
    };
    expect(await reportCli(["--night", FIXTURE_NIGHT, "--no-model"], env, io, () => NOW)).toBe(1);
  });
});
