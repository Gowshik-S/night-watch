/**
 * Writes `runs/<night-id>/night-shift.log`, append-only and crash-safe. Beside it,
 * `night-shift.state.json` records the last event id written and the log's length at that point
 * (and the database's instance id). Each batch is appended and fsynced first, then the state is
 * replaced in one step (temp file, fsync, rename). After a crash between the two, the log is longer
 * than the state says: the torn tail is cut back to the recorded length and written again from the
 * events, so a resume never duplicates a line. A lock file keeps two writers (the agents and
 * `npm run night-log`) from appending at once.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { isNightId, nightWindow, type NightRules } from "@night-watch/shared";
import { z } from "zod";
import type { Db } from "../db/database.js";
import { instanceId } from "../db/instance.js";
import { formatShiftEvents } from "./format.js";
import { readShiftEvents, type ShiftWindow } from "./source.js";

export const NIGHT_SHIFT_FILE = "night-shift.log";
export const NIGHT_SHIFT_STATE_FILE = "night-shift.state.json";
export const NIGHT_SHIFT_LOCK_FILE = "night-shift.lock";
/** A lock older than this is left over from a crash (a sync takes milliseconds). */
export const STALE_LOCK_MS = 60_000;
const BATCH = 1000;

const stateSchema = z.strictObject({
  version: z.literal(1),
  instance: z.string(),
  last_event_id: z.int().nonnegative(),
  bytes: z.int().nonnegative(),
});
export type NightShiftState = z.infer<typeof stateSchema>;

export interface NightShiftTarget {
  /** The night's folder: `<runsDir>/<night-id>`. */
  readonly dir: string;
  /** The night's time range; null: every event (a folder that is not a date). */
  readonly window: ShiftWindow | null;
  /** `NW_TIMEZONE`: the zone of every `HH:MM`. */
  readonly timeZone: string;
}

/**
 * The log for one folder of `runsDir`: a night id (`YYYY-MM-DD`) covers that night's events; any
 * other folder name (such as `pull-the-plug`, from `NW_NIGHT_ID`) covers every event.
 */
export function nightShiftTarget(
  runsDir: string,
  folder: string,
  rules: NightRules,
): NightShiftTarget {
  const window = isNightId(folder) ? nightWindow(folder, rules) : null;
  return {
    dir: join(runsDir, folder),
    window: window === null ? null : { startMs: window.startMs, endMs: window.endMs },
    timeZone: rules.timeZone,
  };
}

export interface SyncResult {
  readonly status: "written" | "busy";
  /** Lines added by this sync. */
  readonly added: number;
  readonly lastEventId: number;
  readonly path: string;
}

export interface SyncOptions {
  /** Start the log over from the first event (`npm run night-log`). */
  readonly rebuild?: boolean;
  readonly nowMs?: number;
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** The saved state, or undefined when it is missing or unreadable. */
export function readState(path: string): NightShiftState | undefined {
  try {
    const parsed = stateSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function writeFileDurably(path: string, text: string, flag: "a" | "w" | "wx"): void {
  const fd = openSync(path, flag);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Replaces the state in one step: a crash leaves the old state or the new one. */
export function writeState(path: string, state: NightShiftState): void {
  const temp = `${path}.${String(process.pid)}.tmp`;
  writeFileDurably(temp, `${JSON.stringify(state)}\n`, "w");
  renameSync(temp, path);
}

/** True when the process could still be holding a lock (EPERM: alive, owned by someone else). */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function lockIsStale(path: string, nowMs: number): boolean {
  try {
    const pid = Number(readFileSync(path, "utf8").trim());
    return nowMs - statSync(path).mtimeMs > STALE_LOCK_MS || !processAlive(pid);
  } catch {
    return true;
  }
}

/** Takes the folder's lock, clearing a stale one. False when another live writer holds it. */
export function acquireLock(path: string, nowMs = Date.now()): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileDurably(path, `${String(process.pid)}\n`, "wx");
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!lockIsStale(path, nowMs)) return false;
      try {
        unlinkSync(path);
      } catch {
        // Another writer removed it first.
      }
    }
  }
  return false;
}

/**
 * Where to start: the saved state when it belongs to this database and matches the log, the
 * state's length when the log has a torn tail, or an empty log otherwise.
 */
export function resumePoint(
  state: NightShiftState | undefined,
  instance: string,
  logBytes: number,
): { readonly state: NightShiftState; readonly truncateTo: number | null } {
  const fresh: NightShiftState = { version: 1, instance, last_event_id: 0, bytes: 0 };
  if (state?.instance !== instance || logBytes < state.bytes)
    return { state: fresh, truncateTo: logBytes === 0 ? null : 0 };
  return { state, truncateTo: logBytes > state.bytes ? state.bytes : null };
}

function appendBatches(db: Db, target: NightShiftTarget, start: NightShiftState) {
  const logPath = join(target.dir, NIGHT_SHIFT_FILE);
  const statePath = join(target.dir, NIGHT_SHIFT_STATE_FILE);
  let state = start;
  let added = 0;
  for (;;) {
    const events = readShiftEvents(db, state.last_event_id, target.window, BATCH);
    const last = events.at(-1);
    if (last === undefined) break;
    const lines = formatShiftEvents(events, target.timeZone);
    const text = lines.map((line) => `${line}\n`).join("");
    if (text !== "") writeFileDurably(logPath, text, "a");
    state = { ...state, last_event_id: last.id, bytes: state.bytes + Buffer.byteLength(text) };
    writeState(statePath, state);
    added += lines.length;
    if (events.length < BATCH) break;
  }
  return { added, lastEventId: state.last_event_id };
}

/** Brings the night's log up to date with the events table. Safe to run any number of times. */
export function syncNightShiftLog(
  db: Db,
  target: NightShiftTarget,
  options: SyncOptions = {},
): SyncResult {
  mkdirSync(target.dir, { recursive: true });
  const logPath = join(target.dir, NIGHT_SHIFT_FILE);
  const lockPath = join(target.dir, NIGHT_SHIFT_LOCK_FILE);
  if (!acquireLock(lockPath, options.nowMs ?? Date.now()))
    return { status: "busy", added: 0, lastEventId: 0, path: logPath };
  try {
    const statePath = join(target.dir, NIGHT_SHIFT_STATE_FILE);
    // A rebuild forgets the old state first, so a crash mid-rebuild starts over again.
    if (options.rebuild === true) rmSync(statePath, { force: true });
    const saved = readState(statePath);
    const point = resumePoint(saved, instanceId(db), fileSize(logPath));
    if (point.truncateTo !== null) truncateSync(logPath, point.truncateTo);
    if (!existsSync(logPath)) writeFileDurably(logPath, "", "a");
    const result = appendBatches(db, target, point.state);
    return { status: "written", ...result, path: logPath };
  } finally {
    unlinkSync(lockPath);
  }
}

/** The log's lines, or none when it has not been written yet. */
export function readNightShiftLines(dir: string): string[] {
  try {
    return readFileSync(join(dir, NIGHT_SHIFT_FILE), "utf8")
      .split("\n")
      .filter((line) => line !== "");
  } catch {
    return [];
  }
}
