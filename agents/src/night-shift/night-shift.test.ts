import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_NIGHT_RULES } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { appendEvent } from "../db/events.js";
import { buildFixtureNight, FIXTURE_NIGHT, MIN, T0 } from "../testing/report-fixture.js";
import { cleanTempDirs, tempDir, testDb } from "../testing/support.js";
import { nightLogCli } from "./cli.js";
import {
  duration,
  formatShiftEvent,
  formatShiftEvents,
  shiftLine,
  shortTarget,
  weakSpotWords,
  type ShiftEvent,
} from "./format.js";
import { startNightShiftLog } from "./service.js";
import { readShiftEvents } from "./source.js";
import {
  acquireLock,
  NIGHT_SHIFT_FILE,
  NIGHT_SHIFT_LOCK_FILE,
  NIGHT_SHIFT_STATE_FILE,
  nightShiftTarget,
  readNightShiftLines,
  readState,
  resumePoint,
  syncNightShiftLog,
} from "./writer.js";

afterEach(cleanTempDirs);

/** 02:14 UTC on the fixture night's morning. */
const AT = T0 + 14 * MIN;

const event = (type: string, data: Record<string, unknown>, extra: Partial<ShiftEvent> = {}) =>
  ({
    id: 1,
    type,
    incidentId: 3,
    actionId: null,
    data,
    createdAtMs: AT,
    ...extra,
  }) satisfies ShiftEvent;

const lines = (e: ShiftEvent, timeZone = "UTC") => formatShiftEvent(e, timeZone);

describe("night-shift line format", () => {
  it("writes `HH:MM  agent  text` with the agent padded like the event's examples", () => {
    expect(shiftLine(AT, "UTC", "sentinel", "flood from 1 visitor, 41 req/s")).toBe(
      "02:14  sentinel     flood from 1 visitor, 41 req/s",
    );
    expect(shiftLine(AT, "UTC", "responder", "x")).toBe("02:14  responder    x");
    expect(shiftLine(AT, "UTC", "system", "x")).toBe("02:14  system       x");
  });

  it("uses the night's time zone", () => {
    const e = event("process_stopped", {});
    expect(lines(e, "UTC")).toEqual(["02:14  system       process stopped cleanly"]);
    expect(lines(e, "Asia/Kolkata")).toEqual(["07:44  system       process stopped cleanly"]);
    expect(lines(e, "America/New_York")).toEqual(["21:14  system       process stopped cleanly"]);
  });

  it("tells Sentinel's incidents apart by what tripped them", () => {
    const opened = (
      triggers: string[],
      signals: Record<string, unknown>,
      subjectKind = "visitor",
    ) =>
      lines(
        event("incident_opened", { triggers }, { incident: { subjectKind, triggers, signals } }),
      );
    expect(opened(["high_rate"], { rps: 41.2, visitors: 1 })).toEqual([
      "02:14  sentinel     flood from 1 visitor, 41 req/s",
    ]);
    expect(opened(["failed_logins", "high_rate"], { failed_logins: 300 })).toEqual([
      "02:14  sentinel     password guessing from 1 visitor, 300 failed logins",
    ]);
    expect(opened(["decoy_hits"], { decoy_hits: 1 })).toEqual([
      "02:14  sentinel     scan from 1 visitor, 1 decoy hit",
    ]);
    expect(opened(["decoy_key_used"], {})).toEqual([
      "02:14  sentinel     fake decoy key used by 1 visitor",
    ]);
    expect(opened(["busy_address"], { visitors: 37, rps: 2.46 }, "address")).toEqual([
      "02:14  sentinel     busy shared address, 37 visitors, 2.5 req/s",
    ]);
    expect(opened(["many_errors"], { rps: 3, visitors: 4 }, "address")).toEqual([
      "02:14  sentinel     many errors from 4 visitors on one address, 3 req/s",
    ]);
    expect(lines(event("incident_opened", { triggers: [] }))).toEqual([
      "02:14  sentinel     unusual traffic from 1 visitor",
    ]);
  });

  it("gives the Analyst's verdict and the Commander's choice for a decision", () => {
    const decision = {
      verdict: "attack",
      confidence: 0.92,
      attackType: "password_guessing",
      finalAction: "slow_down",
      finalDurationSeconds: 300,
    };
    expect(lines(event("decision_recorded", { targets: 1 }, { decision }))).toEqual([
      "02:14  analyst      attack: password guessing (92% sure)",
      "02:14  commander    slow down 1 visitor for 5 min",
    ]);
    const rush = { ...decision, verdict: "real_rush", attackType: null, finalAction: "watch" };
    expect(lines(event("decision_recorded", { targets: 0 }, { decision: rush }))).toEqual([
      "02:14  analyst      real rush, not an attack (92% sure)",
      "02:14  commander    watch only, no limit",
    ]);
    // Without the decision row, the event's own fields still say something.
    expect(
      lines(event("decision_recorded", { verdict: "real_rush", final_action: "escalate" })),
    ).toEqual(["02:14  analyst      real rush", "02:14  commander    hand it to a person"]);
  });

  it("says what the Responder did, for how long, and when a limit ends", () => {
    const done = event(
      "action_done",
      { kind: "slow_down", target: "v-8a3a1f2b" },
      { expiresAtMs: AT + 5 * MIN },
    );
    expect(lines(done)).toEqual(["02:14  responder    slowed v-8a3a for 5 min"]);
    const trap = event("action_done", { kind: "trap", target: "v-77aa00" }, { expiresAtMs: null });
    expect(lines(trap)).toEqual(["02:14  responder    sent v-77aa to the trap"]);
    expect(lines(event("action_done", { kind: "watch", target: "x" }))).toEqual([]);
    expect(lines(event("action_expired", { kind: "slow_down", target: "v-8a3a1f" }))).toEqual([
      "02:14  responder    limit on v-8a3a expired",
    ]);
    expect(lines(event("action_expired", { kind: "trap", target: "v-8a3a1f" }))).toEqual([
      "02:14  responder    v-8a3a let out of the trap",
    ]);
    expect(lines(event("action_failed", { kind: "trap", target: "v-8a3a1f" }))).toEqual([
      "02:14  responder    could not trap v-8a3a, limit not applied",
    ]);
  });

  it("shows a stop and the resume with the step it picked up from", () => {
    expect(lines(event("process_started", { unfinished: 1, unfinished_fixes: 0 }))).toEqual([
      "02:14  system       process started, 1 job left unfinished",
    ]);
    expect(
      lines(
        event("process_stopped_detected", {
          incident_id: 3,
          workflow: "incident",
          step_index: 2,
          total_steps: 4,
        }),
      ),
    ).toEqual([
      "02:14  system       found the last run stopped mid-job: incident 3 at step 2 of 4",
    ]);
    expect(lines(event("process_stopped_detected", { incident_id: null }))).toEqual([
      "02:14  system       found the last run stopped without a clean shutdown",
    ]);
    expect(
      lines(event("incident_resumed", { incident_id: 3, step_index: 2, total_steps: 4 })),
    ).toEqual(["02:14  system       picked up again from step 2 of 4 (incident 3)"]);
    expect(
      lines(
        event("incident_resumed", {
          incident_id: 3,
          workflow: "fix",
          step_index: 3,
          total_steps: 6,
        }),
      ),
    ).toEqual(["02:14  system       picked up again from step 3 of 6 (the fix for incident 3)"]);
  });

  it("follows a fix from Tirion to the Judge, the pull request and SonarQube", () => {
    const fix = { weakness: "login_lockout" };
    expect(lines(event("fix_requested", { weakness: "login_lockout" }))).toEqual([
      "02:14  commander    asked tirion to fix the login lockout",
    ]);
    expect(lines(event("fix_started", {}, fix))).toEqual([
      "02:14  fixer        tirion started on the login lockout",
    ]);
    expect(lines(event("tirion_run_finished", { ok: true, attempt: 1 }, fix))).toEqual([
      "02:14  fixer        tirion finished a fix for the login lockout (try 1)",
    ]);
    expect(lines(event("tirion_run_finished", { ok: false, outcome: "timed_out" }, fix))).toEqual([
      "02:14  fixer        tirion run ended without a fix (timed out)",
    ]);
    expect(lines(event("judge_check", { check: "rush replay", passed: false }))).toEqual([
      "02:14  judge        rush replay: failed",
    ]);
    expect(lines(event("pr_opened", { number: 12 }, fix))).toEqual([
      "02:14  fixer        tirion fixed the login lockout (PR #12)",
    ]);
    expect(lines(event("sonar_gate", { status: "passed", configured: true }))).toEqual([
      "02:14  sonarqube    quality gate: PASSED",
    ]);
    expect(lines(event("sonar_gate", { status: "pending", configured: false }))).toEqual([
      "02:14  sonarqube    quality gate: not configured",
    ]);
    expect(
      lines(event("fix_failed", { status: "failed", stage: "sonar", reason: "gate failed" })),
    ).toEqual(["02:14  sonarqube    fix failed: gate failed"]);
    expect(
      lines(
        event(
          "fix_failed",
          {
            status: "skipped",
            stage: "tirion",
            reason: "the nightly cap of 4 Tirion runs is reached",
          },
          fix,
        ),
      ),
    ).toEqual([
      "02:14  fixer        fix for the login lockout skipped: the nightly cap of 4 Tirion runs is reached",
    ]);
  });

  it("tells CI failing before the SonarQube scan from a failed quality gate", () => {
    expect(lines(event("sonar_gate", { status: "failed", configured: true }))).toEqual([
      "02:14  sonarqube    quality gate: FAILED",
    ]);
    expect(
      lines(
        event("sonar_gate", { status: "failed", configured: true, ci_failed_step: "npm test" }),
      ),
    ).toEqual([
      "02:14  sonarqube    quality gate: NOT RUN, CI checks failed before the scan (npm test)",
    ]);
    expect(
      lines(
        event("fix_failed", {
          status: "failed",
          stage: "sonar",
          reason: "CI checks failed before the SonarQube scan: npm test",
        }),
      ),
    ).toEqual([
      "02:14  sonarqube    fix failed: CI checks failed before the SonarQube scan: npm test",
    ]);
    expect(weakSpotWords("upload_quota")).toBe("the upload quota");
    expect(weakSpotWords(null)).toBe("the weak spot");
  });

  it("covers the report and leaves audit events out", () => {
    expect(lines(event("report_written", {}))).toEqual([
      "02:14  report       morning report written",
    ]);
    expect(lines(event("report_delivered", { ok: true, channel: "discord" }))).toEqual([
      "02:14  report       morning report sent (discord)",
    ]);
    expect(lines(event("report_delivered", { ok: false, channel: "discord" }))).toEqual([
      "02:14  report       morning report not sent (discord)",
    ]);
    const email = (ok: boolean, detail?: string) =>
      lines(
        event("report_delivered", {
          ok,
          channel: "email",
          ...(detail === undefined ? {} : { detail }),
        }),
      );
    expect(email(true, "emailed to g…@example.com")).toEqual([
      "02:14  report       morning report emailed to g…@example.com",
    ]);
    expect(email(true, "ok")).toEqual(["02:14  report       morning report emailed"]);
    expect(email(false, "Graph refused the send (HTTP 403)")).toEqual([
      "02:14  report       email failed: Graph refused the send (HTTP 403)",
    ]);
    expect(email(false)).toEqual(["02:14  report       email failed: no reason given"]);
    for (const type of ["model_call", "fix_step_done", "windows_pruned", "made_up_kind"])
      expect(lines(event(type, {}))).toEqual([]);
  });

  it("masks addresses and never copies secrets or line breaks", () => {
    expect(lines(event("action_done", { kind: "slow_down", target: "198.51.100.23" }))).toEqual([
      "02:14  responder    slowed 198.51.100.x",
    ]);
    const [failed] = lines(
      event("fix_failed", {
        status: "rejected",
        stage: "judge",
        reason: "from 203.0.113.7 password=fake-pass-1 sent\nsecond line `code`",
      }),
    );
    expect(failed).toContain("203.0.113.x");
    expect(failed).not.toContain("fake-pass-1");
    expect(failed).not.toContain("\n");
    expect(failed).not.toContain("`");
    expect(failed?.startsWith("02:14  judge        fix rejected: ")).toBe(true);
    expect(shortTarget("2001:db8:1:2::7")).not.toContain("::7");
    expect(shortTarget("<script>alert(1)</script>")).not.toMatch(/[<>()]/);
  });

  it("puts limits in words", () => {
    expect(duration(45)).toBe("45 s");
    expect(duration(299.6)).toBe("5 min");
    expect(duration(7200)).toBe("2 h");
  });
});

describe("night-shift log events", () => {
  it("reads a whole night with the rows each line needs", () => {
    const { db } = testDb();
    buildFixtureNight(db);
    const window = nightShiftTarget("runs", FIXTURE_NIGHT, DEFAULT_NIGHT_RULES).window;
    const text = formatShiftEvents(readShiftEvents(db, 0, window), "UTC").join("\n");
    expect(text).toContain("02:00  sentinel     flood from 1 visitor");
    expect(text).toContain("02:00  analyst      attack: flood");
    expect(text).toContain("02:00  commander    slow down 1 visitor for 10 min");
    expect(text).toContain("02:00  responder    slowed bot-1 for 10 min");
    expect(text).toContain("02:10  responder    limit on bot-1 expired");
    expect(text).toContain("02:30  system       picked up again from step 3 of 4 (incident 2)");
    expect(text).toContain("sent scan-9 to the trap for 15 min");
    expect(text).not.toMatch(/\d+\.\d+\.\d+\.\d{1,3}\b/);
  });

  it("only takes events inside the night, and every event for a folder that is not a date", () => {
    const { db } = testDb();
    appendEvent(db, { type: "process_stopped", data: {} }, T0 - 24 * 60 * MIN);
    appendEvent(db, { type: "process_stopped", data: {} }, T0);
    const rules = DEFAULT_NIGHT_RULES;
    expect(readShiftEvents(db, 0, nightShiftTarget("r", FIXTURE_NIGHT, rules).window)).toHaveLength(
      1,
    );
    expect(
      readShiftEvents(db, 0, nightShiftTarget("r", "pull-the-plug", rules).window),
    ).toHaveLength(2);
  });
});

describe("night-shift log file", () => {
  const setup = () => {
    const { db } = testDb();
    const target = nightShiftTarget(tempDir("nw-runs-"), FIXTURE_NIGHT, DEFAULT_NIGHT_RULES);
    const logPath = join(target.dir, NIGHT_SHIFT_FILE);
    const read = () => readFileSync(logPath, "utf8");
    return { db, target, logPath, read };
  };

  it("appends only new events, and a second sync adds nothing", () => {
    const { db, target, read } = setup();
    appendEvent(db, { type: "process_started", data: { unfinished: 0 } }, T0);
    appendEvent(db, { type: "model_call", data: {} }, T0 + MIN);
    expect(syncNightShiftLog(db, target)).toMatchObject({ status: "written", added: 1 });
    appendEvent(db, { type: "sonar_gate", data: { status: "passed" } }, T0 + 2 * MIN);
    expect(syncNightShiftLog(db, target).added).toBe(1);
    expect(syncNightShiftLog(db, target).added).toBe(0);
    expect(read()).toBe(
      "02:00  system       process started\n02:02  sonarqube    quality gate: PASSED\n",
    );
    expect(readState(join(target.dir, NIGHT_SHIFT_STATE_FILE))).toMatchObject({
      last_event_id: 3,
      bytes: Buffer.byteLength(read()),
    });
    expect(existsSync(join(target.dir, NIGHT_SHIFT_LOCK_FILE))).toBe(false);
  });

  it("never duplicates a line after a crash between the append and the saved state", () => {
    const { db, target, logPath, read } = setup();
    appendEvent(db, { type: "process_started", data: {} }, T0);
    syncNightShiftLog(db, target);
    const before = read();
    appendEvent(db, { type: "report_written", data: {} }, T0 + 2 * MIN);
    // The killed process had appended the new line (and half of another) but not saved its state.
    appendFileSync(logPath, "02:02  report       morning report written\n02:0");
    appendEvent(db, { type: "process_started", data: {} }, T0 + 3 * MIN);
    syncNightShiftLog(db, target);
    expect(read()).toBe(
      `${before}02:02  report       morning report written\n02:03  system       process started\n`,
    );
    expect(readNightShiftLines(target.dir)).toHaveLength(3);
  });

  it("starts over for another database, a shortened log or a rebuild", () => {
    const { db, target, logPath, read } = setup();
    appendEvent(db, { type: "process_started", data: {} }, T0);
    syncNightShiftLog(db, target);
    const once = read();
    // A fresh database (the pull-the-plug demo starts one) with the same event ids.
    const other = testDb().db;
    appendEvent(other, { type: "process_stopped", data: {} }, T0);
    syncNightShiftLog(other, target);
    expect(read()).toBe("02:00  system       process stopped cleanly\n");
    syncNightShiftLog(db, target);
    expect(read()).toBe(once);
    writeFileSync(logPath, "");
    syncNightShiftLog(db, target);
    expect(read()).toBe(once);
    expect(syncNightShiftLog(db, target, { rebuild: true }).added).toBe(1);
    expect(read()).toBe(once);
  });

  it("plans the resume from the state and the log's length", () => {
    const state = { version: 1 as const, instance: "a", last_event_id: 9, bytes: 100 };
    expect(resumePoint(state, "a", 100)).toEqual({ state, truncateTo: null });
    expect(resumePoint(state, "a", 130)).toEqual({ state, truncateTo: 100 });
    expect(resumePoint(state, "a", 50).state.last_event_id).toBe(0);
    expect(resumePoint(state, "b", 100)).toMatchObject({ truncateTo: 0 });
    expect(resumePoint(undefined, "a", 0)).toMatchObject({ truncateTo: null });
  });

  it("waits while another live writer holds the lock, and clears a stale one", () => {
    const { db, target } = setup();
    const lock = join(target.dir, NIGHT_SHIFT_LOCK_FILE);
    syncNightShiftLog(db, target);
    // PID 1 is always alive (EPERM counts as alive).
    writeFileSync(lock, "1\n");
    expect(syncNightShiftLog(db, target, { nowMs: Date.now() }).status).toBe("busy");
    expect(syncNightShiftLog(db, target, { nowMs: Date.now() + 120_000 }).status).toBe("written");
    writeFileSync(lock, "999999999\n");
    expect(acquireLock(lock)).toBe(true);
  });
});

describe("night-shift log service and CLI", () => {
  it("keeps the folders up to date and logs a failure once", () => {
    const { db } = testDb();
    const runsDir = tempDir("nw-runs-");
    appendEvent(db, { type: "process_started", data: {} }, T0);
    const errors: string[] = [];
    const logger = { info: () => undefined, error: (message: string) => errors.push(message) };
    const service = startNightShiftLog({
      db,
      runsDir,
      folders: () => [FIXTURE_NIGHT, FIXTURE_NIGHT],
      rules: DEFAULT_NIGHT_RULES,
      logger,
    });
    service.sync();
    service.stop();
    expect(readNightShiftLines(join(runsDir, FIXTURE_NIGHT))).toEqual([
      "02:00  system       process started",
    ]);
    // A file where the folder should be: the sync fails, is logged once, and never throws.
    writeFileSync(join(runsDir, "blocked"), "");
    const broken = startNightShiftLog({
      db,
      runsDir,
      folders: () => ["blocked"],
      rules: DEFAULT_NIGHT_RULES,
      logger,
    });
    broken.sync();
    broken.sync();
    broken.stop();
    expect(errors).toEqual(["night-shift log not updated"]);
  });

  it("regenerates a night's log from the events table", () => {
    const { db, path } = testDb();
    buildFixtureNight(db);
    db.close();
    const runsDir = tempDir("nw-runs-");
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    const env = { NW_DB_PATH: path, NW_RUNS_DIR: runsDir, NW_TIMEZONE: "UTC" };
    expect(nightLogCli(["--night", FIXTURE_NIGHT], env, io)).toBe(0);
    expect(out[0]).toContain(`night-shift log for ${FIXTURE_NIGHT}`);
    const first = readNightShiftLines(join(runsDir, FIXTURE_NIGHT));
    expect(first.length).toBeGreaterThan(5);
    expect(nightLogCli(["--night", FIXTURE_NIGHT], env, io)).toBe(0);
    expect(readNightShiftLines(join(runsDir, FIXTURE_NIGHT))).toEqual(first);
    // NW_NIGHT_ID names the folder by default, as it does for the run log.
    expect(nightLogCli([], { ...env, NW_NIGHT_ID: "pull-the-plug" }, io)).toBe(0);
    expect(readNightShiftLines(join(runsDir, "pull-the-plug"))).toEqual(first);
    expect(nightLogCli(["--night", "2026-02-30"], env, io)).toBe(2);
    expect(nightLogCli(["--night", "../etc"], env, io)).toBe(2);
    expect(nightLogCli(["--bogus"], env, io)).toBe(2);
    expect(err).toHaveLength(3);
  });
});
