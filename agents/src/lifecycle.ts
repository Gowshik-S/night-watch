import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_NIGHT_RULES, nightIdFor, type NightRules } from "@night-watch/shared";
import type { CrashPoint } from "./config/env.js";
import { unfinishedWorkflows } from "./db/checkpoints.js";
import type { Db } from "./db/database.js";
import { appendEvent, listEvents } from "./db/events.js";
import type { LeaseOwner } from "./db/leases.js";
import { FIX_WORKFLOW } from "./db/workflow-kinds.js";
import type { Logger } from "./log.js";
import { positionIn } from "./workflow/durable.js";
import { stepPosition, type StepPosition } from "./workflow/runner.js";

/**
 * The night a moment belongs to: the local date of the evening it started (from `NW_NIGHT_CUTOFF`
 * to the next cutoff in `NW_TIMEZONE`, the same rules as the morning report and the dashboard), so
 * one night's run log is one folder even across midnight. Pure.
 */
export function nightId(nowMs: number, rules: NightRules = DEFAULT_NIGHT_RULES): string {
  return nightIdFor(nowMs, rules);
}

/** `runs/<night-id>/night-watch.log`. */
export function nightLogPath(runsDir: string, night: string): string {
  return join(runsDir, night, "night-watch.log");
}

/** One timestamped, human-readable line. Pure. */
export function formatLogLine(
  ts: Date,
  level: "info" | "error",
  message: string,
  fields?: Record<string, unknown>,
): string {
  const extra =
    fields === undefined || Object.keys(fields).length === 0 ? "" : ` ${JSON.stringify(fields)}`;
  return `${ts.toISOString()} ${level === "info" ? "INFO " : "ERROR"} ${message}${extra}\n`;
}

/**
 * A logger that also appends every line to the night's run log. Each line is written with one
 * synchronous append, so a `kill -9` never loses a line that was already logged.
 */
export function nightLogger(base: Logger, path: string, now: () => number = Date.now): Logger {
  mkdirSync(dirname(path), { recursive: true });
  const write = (level: "info" | "error", message: string, fields?: Record<string, unknown>) => {
    appendFileSync(path, formatLogLine(new Date(now()), level, message, fields));
  };
  return {
    info: (message, fields) => {
      write("info", message, fields);
      base.info(message, fields);
    },
    error: (message, fields) => {
      write("error", message, fields);
      base.error(message, fields);
    },
  };
}

export interface StartupReport {
  /** The previous process started and never recorded a clean stop: it was killed or crashed. */
  readonly stoppedUncleanly: boolean;
  readonly previousPid: number | undefined;
  readonly previousStartMs: number | undefined;
  /** Incidents whose workflow is unfinished, and where each one stands. */
  readonly unfinished: readonly { readonly incidentId: number; readonly position: StepPosition }[];
  /** Incidents whose fix workflow (phase 6) is unfinished, and where each one stands. */
  readonly unfinishedFixes: readonly {
    readonly incidentId: number;
    readonly position: StepPosition;
  }[];
}

/** What the events say about the previous process, and which workflows are unfinished. */
export function inspectStartup(db: Db): StartupReport {
  const lifecycle = [
    ...listEvents(db, { type: "process_started" }),
    ...listEvents(db, { type: "process_stopped" }),
  ].sort((a, b) => a.id - b.id);
  const last = lifecycle.at(-1);
  const lastStart = lifecycle.findLast((e) => e.type === "process_started");
  const pid = lastStart?.data.pid;
  return {
    stoppedUncleanly: last?.type === "process_started",
    previousPid: typeof pid === "number" ? pid : undefined,
    previousStartMs: lastStart?.createdAtMs,
    unfinished: unfinishedWorkflows(db).map((row) => ({
      incidentId: row.incidentId,
      position: stepPosition(row.checkpoint),
    })),
    unfinishedFixes: unfinishedWorkflows(db, FIX_WORKFLOW).map((row) => ({
      incidentId: row.incidentId,
      position: positionIn(FIX_WORKFLOW.steps, row.checkpoint),
    })),
  };
}

/**
 * Records and logs the start of this process: `process_started`, then, when the previous process
 * was killed, `process_stopped_detected` once per incident it left mid-workflow (or once with no
 * incident when it left none). Call before any workflow resumes.
 */
export function recordStartup(
  db: Db,
  owner: LeaseOwner,
  logger: Logger,
  nowMs: number,
): StartupReport {
  const report = inspectStartup(db);
  appendEvent(
    db,
    {
      type: "process_started",
      data: {
        pid: owner.pid,
        host: owner.host,
        owner: owner.id,
        unfinished: report.unfinished.length,
        unfinished_fixes: report.unfinishedFixes.length,
      },
    },
    nowMs,
  );
  logger.info(`night watch started (pid ${String(owner.pid)})`);
  const count = `${String(report.unfinished.length)} incident${report.unfinished.length === 1 ? "" : "s"}`;
  if (report.stoppedUncleanly) {
    const since =
      report.previousStartMs === undefined
        ? ""
        : `, started at ${new Date(report.previousStartMs).toISOString()}`;
    logger.error(
      `detected that night watch was stopped without a clean shutdown (pid ${String(report.previousPid ?? "?")}${since}); ` +
        `${count} were in the middle of their workflow`,
    );
    const stopped = [
      ...report.unfinished.map((u) => ({ ...u, workflow: "incident", label: "incident" })),
      ...report.unfinishedFixes.map((u) => ({ ...u, workflow: "fix", label: "fix for incident" })),
    ];
    for (const { incidentId, position, workflow, label } of stopped) {
      appendEvent(
        db,
        {
          type: "process_stopped_detected",
          incidentId,
          data: {
            incident_id: incidentId,
            workflow,
            step: position.step,
            step_index: position.index,
            total_steps: position.total,
            previous_pid: report.previousPid ?? null,
          },
        },
        nowMs,
      );
      logger.info(
        `${label} ${String(incidentId)} was stopped at step ${String(position.index)} of ${String(position.total)} (${position.step})`,
      );
    }
    if (stopped.length === 0)
      appendEvent(
        db,
        {
          type: "process_stopped_detected",
          data: {
            incident_id: null,
            step: null,
            step_index: null,
            total_steps: null,
            previous_pid: report.previousPid ?? null,
          },
        },
        nowMs,
      );
  } else if (report.unfinished.length > 0) {
    logger.info(`${count} paused at the last shutdown will be picked up again`);
  }
  return report;
}

/**
 * Test only (`NW_TEST_CRASH_POINT`, refused in production): a hook that kills this process with
 * SIGKILL when `point` is the configured one, so the crash test can cut it off exactly there (between
 * the shop's answer and recording it, or inside a Sentinel poll's transaction). Undefined otherwise.
 */
export function crashPointHook(
  configured: CrashPoint | undefined,
  point: CrashPoint,
  logger: Logger,
  kill: () => void = () => process.kill(process.pid, "SIGKILL"),
): (() => void) | undefined {
  if (configured !== point) return undefined;
  return () => {
    logger.error(`test crash point reached: ${point}; killing the process with SIGKILL`);
    kill();
  };
}

/** Records a clean stop, so the next start does not report a crash. */
export function recordStop(db: Db, owner: LeaseOwner, logger: Logger, nowMs: number): void {
  appendEvent(
    db,
    { type: "process_stopped", data: { pid: owner.pid, owner: owner.id, clean: true } },
    nowMs,
  );
  logger.info(`night watch stopped cleanly (pid ${String(owner.pid)})`);
}
