/**
 * The report's view of a night (see `@night-watch/shared`'s night rules): a night runs from the
 * cutoff (`NW_NIGHT_CUTOFF`, default 12:00) to the next day's cutoff in `NW_TIMEZONE` (default
 * UTC), and its id is the local date it started on, so it is the same before and after a crash.
 */
import {
  isNightId,
  localClock,
  nightIdFor,
  localDateTime,
  nightEndMs as sharedNightEndMs,
  nightWindow as sharedNightWindow,
  type NightRules,
} from "@night-watch/shared";

export {
  DAY_MS,
  isNightId,
  nightIdFor,
  NIGHT_ID_PATTERN,
  type NightRules,
} from "@night-watch/shared";

export interface NightWindow {
  readonly nightId: string;
  readonly startMs: number;
  /** Exclusive. */
  readonly endMs: number;
  /** The rules the window came from; every time in the report is shown in `rules.timeZone`. */
  readonly rules: NightRules;
}

/** The time range a night covers. Throws on a malformed id. */
export function nightWindow(nightId: string, rules: NightRules): NightWindow {
  return { ...sharedNightWindow(nightId, rules), rules };
}

/** `HH:MM` on the night's wall clock, for a table whose header names the zone. */
export function clock(ms: number, timeZone: string): string {
  return localClock(ms, timeZone);
}

/** `HH:MM <zone>`: a time in running text always says which zone it is in. */
export function zonedClock(ms: number, timeZone: string): string {
  return `${localClock(ms, timeZone)} ${timeZone}`;
}

/** `YYYY-MM-DD HH:MM` on the night's wall clock. */
export function zonedDateTime(ms: number, timeZone: string): string {
  return localDateTime(ms, timeZone);
}

/**
 * The night the report is for: `NW_NIGHT_ID` when it is a date (`YYYY-MM-DD`), so the report goes
 * to the same folder as the run log; otherwise the night `nowMs` belongs to. A non-date
 * `NW_NIGHT_ID` (such as `pull-the-plug`) only names the run log folder.
 */
export function reportNightId(
  configured: string | undefined,
  nowMs: number,
  rules: NightRules,
): string {
  return configured !== undefined && isNightId(configured) ? configured : nightIdFor(nowMs, rules);
}

/** When the night ends for a local `HH:MM` end time, or undefined for a malformed value. */
export function nightEndMs(window: NightWindow, end: string): number | undefined {
  return sharedNightEndMs(window, end, window.rules);
}
