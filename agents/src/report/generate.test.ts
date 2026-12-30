import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listEvents } from "../db/events.js";
import {
  attack,
  buildFixtureNight,
  decide,
  FIXTURE_NIGHT,
  FIXTURE_RULES,
  fixtureTruth,
  incident,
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
      rules: FIXTURE_RULES,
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
    // The night-shift log comes first, before the headline, and keeps out the report's own lines.
    const shift = markdown.indexOf("## Night-shift log (UTC)");
    expect(shift).toBeGreaterThan(0);
    expect(shift).toBeLessThan(markdown.indexOf("**"));
    expect(markdown).toContain("02:00  sentinel     flood from 1 visitor");
    expect(markdown).not.toContain("morning report written");
    expect(readFileSync(join(runsDir, FIXTURE_NIGHT, "night-shift.log"), "utf8")).toContain(
      "report       morning report sent (test)",
    );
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
    expect(markdown).toContain("| Time (UTC) | Incident |");
    expect(markdown).toContain("| 02:20 | #2 | 203.0.113.x |");
    expect(markdown).toContain("_Night 2026-12-17 (2026-12-17 12:00 to 2026-12-18 12:00 UTC)._");
    expect(markdown).toContain("- 02:30 UTC: Night Watch stopped");
    expect(markdown).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
    expect(markdown).not.toContain("<script>");
  });

  it("writes a short quiet-night report for an empty night", async () => {
    const { db } = testDb();
    const result = await generateMorningReport({
      db,
      nightId: "2026-01-01",
      rules: FIXTURE_RULES,
      runsDir: tempDir(),
      maxModelCalls: 0,
    });
    expect(result.markdown).toContain("A quiet night: nothing looked wrong and nothing needs you.");
    expect(result.markdown).toContain("No incidents.");
  });

  it.each([
    ["w-ghost", "I missed 1 attack wave"],
    ["bot-flood", "I missed 4 attack waves"],
    ["not json", "I found 1 problem"],
  ])("flags mistakes in the headline without any incidents (%s)", async (match, expected) => {
    const { db } = testDb();
    const truthDir = tempDir();
    const truth = fixtureTruth()
      .split("\n")
      .filter((line) => line.includes(match))
      .join("\n");
    writeFileSync(join(truthDir, TRUTH_FILE), truth);
    const result = await generateMorningReport({
      db,
      nightId: FIXTURE_NIGHT,
      rules: FIXTURE_RULES,
      runsDir: tempDir(),
      truthDir,
      maxModelCalls: 0,
      now: () => NOW,
    });
    expect(result.markdown).toContain(`**No incidents were raised, but ${expected}.**`);
  });
});

const config = (overrides: Partial<ReportConfig> = {}): ReportConfig => ({
  ...readReportConfig({}),
  runsDir: tempDir("nw-runs-"),
  ...overrides,
});

describe("the night-end trigger", () => {
  const trig = (overrides: Partial<Parameters<typeof nightOverReason>[2]> = {}) => ({
    nightEnd: undefined,
    quietMs: 0,
    night: FIXTURE_RULES,
    maxWaveMs: 60 * MIN,
    ...overrides,
  });

  it("fires at the configured end time", () => {
    const at = (iso: string) =>
      nightOverReason(Date.parse(iso), FIXTURE_NIGHT, trig({ nightEnd: "06:00" }), undefined);
    expect(at("2026-12-18T05:59:00Z")).toBeUndefined();
    expect(at("2026-12-18T06:00:00Z")).toBe("the night ended at 06:00 UTC");
    expect(nightOverReason(T0, FIXTURE_NIGHT, trig(), undefined)).toBeUndefined();
    expect(
      nightOverReason(Date.parse("2026-12-18T12:00:00Z"), FIXTURE_NIGHT, trig(), undefined),
    ).toMatch(/cutoff/);
  });

  it("reads the end time on the local clock", () => {
    const kolkata = { timeZone: "Asia/Kolkata", cutoff: "12:00" };
    const cfg = trig({ nightEnd: "06:00", night: kolkata });
    // 06:00 IST is 00:30 UTC.
    expect(
      nightOverReason(Date.parse("2026-12-18T00:29:00Z"), FIXTURE_NIGHT, cfg, undefined),
    ).toBeUndefined();
    expect(nightOverReason(Date.parse("2026-12-18T00:30:00Z"), FIXTURE_NIGHT, cfg, undefined)).toBe(
      "the night ended at 06:00 Asia/Kolkata",
    );
  });

  it("fires after the last wave in the truth file plus a quiet period", () => {
    const truth = parseTruth(fixtureTruth());
    const lastEnd = T0 + 110 * MIN;
    const cfg = trig({ quietMs: 10 * MIN });
    expect(nightOverReason(lastEnd + 5 * MIN, FIXTURE_NIGHT, cfg, truth)).toBeUndefined();
    expect(nightOverReason(lastEnd + 10 * MIN, FIXTURE_NIGHT, cfg, truth)).toMatch(/quiet/);
    const running = parseTruth(
      `${fixtureTruth()}\n${JSON.stringify({ event: "started", run_id: "run-1", wave_id: "w-late", pattern: "quiet", started_at: new Date(lastEnd).toISOString(), address: "net-z", expected_verdict: "normal" })}`,
    );
    // An unfinished wave holds the trigger back, but only up to the longest wave length.
    expect(nightOverReason(lastEnd + 30 * MIN, FIXTURE_NIGHT, cfg, running)).toBeUndefined();
    expect(nightOverReason(lastEnd + 70 * MIN, FIXTURE_NIGHT, cfg, running)).toMatch(/quiet/);
  });

  it("ignores waves from other nights, even unfinished ones", () => {
    const stale = JSON.stringify({
      event: "started",
      run_id: "run-0",
      wave_id: "w-old",
      pattern: "quiet",
      started_at: new Date(T0 - 2 * 24 * 60 * MIN).toISOString(),
      address: "net-z",
      expected_verdict: "normal",
    });
    const truth = parseTruth(`${stale}\n${fixtureTruth()}`);
    const cfg = trig({ quietMs: 10 * MIN, maxWaveMs: 24 * 60 * MIN * 10 });
    expect(nightOverReason(T0 + 120 * MIN, FIXTURE_NIGHT, cfg, truth)).toMatch(/quiet/);
    expect(nightOverReason(T0 + 120 * MIN, FIXTURE_NIGHT, cfg, parseTruth(stale))).toBeUndefined();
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
    expect(await early.check()).toEqual([]);
    const watcher = new NightEndWatcher({
      ...options,
      now: () => Date.parse("2026-12-18T06:01:00Z"),
    });
    expect(await watcher.check()).toEqual([FIXTURE_NIGHT]);
    expect(reportWritten(db, FIXTURE_NIGHT)).toBe(true);
    const restarted = new NightEndWatcher({
      ...options,
      now: () => Date.parse("2026-12-18T06:02:00Z"),
    });
    expect(await restarted.check()).toEqual([]);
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
          webhookUrl: "https://discord.com/api/webhooks/1/t",
          email: readReportConfig({ NW_REPORT_EMAIL_TO: "owner@example.com" }).email,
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
    expect(
      readReportConfig({ NW_TIMEZONE: "Asia/Kolkata", NW_NIGHT_CUTOFF: "18:00" }).night,
    ).toEqual({ timeZone: "Asia/Kolkata", cutoff: "18:00" });
    expect(() => readReportConfig({ NW_NIGHT_END: "12:00" })).toThrow(/must differ/);
    expect(() => readReportConfig({ NW_NIGHT_END: "18:00", NW_NIGHT_CUTOFF: "18:00" })).toThrow(
      /must differ/,
    );
    expect(() => readReportConfig({ NW_TIMEZONE: "Nowhere/City" })).toThrow(/NW_TIMEZONE/);
  });

  it("only accepts a Discord webhook", () => {
    const hook = (url: string) => () => readReportConfig({ NW_REPORT_WEBHOOK_URL: url });
    expect(hook("https://discord.com/api/webhooks/123/abc-DEF_1")).not.toThrow();
    expect(hook("https://discordapp.com/api/webhooks/123/abc")).not.toThrow();
    expect(hook("https://evil.example/api/webhooks/123/abc")).toThrow();
    expect(hook("https://discord.com.evil.example/api/webhooks/123/abc")).toThrow();
    expect(hook("https://discord.com/api/other/123/abc")).toThrow();
    expect(hook("https://discord.com:8443/api/webhooks/123/abc")).toThrow();
    expect(hook("https://u:p@discord.com/api/webhooks/123/abc")).toThrow();
    expect(hook("not a url")).toThrow();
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

  it("delivers an earlier night once per channel, and again only with --resend", async () => {
    const { db, path } = testDb();
    buildFixtureNight(db);
    db.close();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    const env = { NW_DB_PATH: path, NW_RUNS_DIR: tempDir("nw-runs-") };
    const channel = counting();
    const run = (...extra: string[]) =>
      reportCli(
        ["--night", FIXTURE_NIGHT, "--no-model", ...extra],
        env,
        io,
        () => NOW,
        () => [channel],
      );
    expect(await run()).toBe(0);
    expect(await run()).toBe(0);
    expect(channel.sends).toBe(1);
    expect(out.at(-1)).toContain("test: already_sent");
    expect(await run("--resend")).toBe(0);
    expect(channel.sends).toBe(2);
    expect(out.at(-1)).toBe("  test: sent (ok)");
    const failing: DeliveryChannel = {
      name: "down",
      send: () => Promise.reject(new Error("down")),
    };
    expect(
      await reportCli(
        ["--night", FIXTURE_NIGHT, "--no-model"],
        env,
        io,
        () => NOW,
        () => [failing],
      ),
    ).toBe(1);
  });

  it("keeps the underscores of env var names in the rule-based fallback note", async () => {
    const { db, path } = testDb();
    buildFixtureNight(db);
    const id = incident(db, { subject: "nokey-1", address: "192.0.2.7", atMs: T0 + 90 * MIN });
    const note = "analyst: ANTHROPIC_API_KEY is not set; used the rule-based answer";
    decide(db, id, 1, attack("scan"), "watch", 0, T0 + 90 * MIN, note);
    db.close();
    const runsDir = tempDir("nw-runs-");
    const io = { out: () => undefined, err: () => undefined };
    const env = { NW_DB_PATH: path, NW_RUNS_DIR: runsDir };
    const args = ["--night", FIXTURE_NIGHT, "--no-model", "--no-deliver"];
    expect(await reportCli(args, env, io, () => NOW)).toBe(0);
    const markdown = readFileSync(join(runsDir, FIXTURE_NIGHT, "morning-report.md"), "utf8");
    expect(markdown).toContain(
      "1 agent answer(s) came from the rule-based fallback instead of the model: ANTHROPIC_API_KEY is not set.",
    );
    expect(markdown).not.toContain("ANTHROPICAPIKEY");
  });

  it("treats email without Graph settings as skipped, not as a failed run", async () => {
    const dir = tempDir("nw-cli-");
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    const env = {
      NW_DB_PATH: join(dir, "db.sqlite"),
      NW_RUNS_DIR: join(dir, "runs"),
      NW_REPORT_EMAIL_TO: "owner@example.com",
    };
    expect(await reportCli(["--night", FIXTURE_NIGHT, "--no-model"], env, io, () => NOW)).toBe(0);
    expect(out.join("\n")).toContain("email: skipped");
  });

  it("defaults to NW_NIGHT_ID when it is a date", async () => {
    const dir = tempDir("nw-cli-");
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    const env = {
      NW_DB_PATH: join(dir, "db.sqlite"),
      NW_RUNS_DIR: join(dir, "runs"),
      NW_NIGHT_ID: "2026-12-01",
    };
    expect(await reportCli(["--no-model"], env, io, () => NOW)).toBe(0);
    expect(existsSync(join(dir, "runs", "2026-12-01", "morning-report.md"))).toBe(true);
  });
});
