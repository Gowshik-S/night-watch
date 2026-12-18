/**
 * Nights, the same for the agents (run logs, morning report) and the dashboard. A night runs from a
 * cutoff time (`NW_NIGHT_CUTOFF`, local `HH:MM`, default 12:00) to the same time the next day, in
 * one IANA time zone (`NW_TIMEZONE`, default UTC). Its id is the local date it started on, so the id
 * is the same before and after a crash. Pure apart from reading the time zone database.
 */
export const NIGHT_ID_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const DAY_MS = 24 * 60 * 60 * 1000;

export interface NightRules {
  /** IANA time zone name, such as `UTC` or `Asia/Kolkata`. */
  readonly timeZone: string;
  /** Local `HH:MM` at which one night hands over to the next. */
  readonly cutoff: string;
}

export const DEFAULT_NIGHT_RULES: NightRules = { timeZone: "UTC", cutoff: "12:00" };

export interface NightWindow {
  readonly nightId: string;
  readonly startMs: number;
  /** Exclusive. */
  readonly endMs: number;
}

/** Minutes after midnight for an `HH:MM` clock, or undefined for anything else. */
export function clockMinutes(clock: string): number | undefined {
  const match = CLOCK_PATTERN.exec(clock);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return Number(match[1]) * 60 + Number(match[2]);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (found === undefined) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, found);
  }
  return found;
}

/** True for a time zone name the runtime knows. */
export function isTimeZone(name: string): boolean {
  if (name.trim() === "") return false;
  try {
    formatter(name);
    return true;
  } catch {
    return false;
  }
}

interface Wall {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function wallClock(ms: number, timeZone: string): Wall {
  const parts = formatter(timeZone).formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** How far the zone's wall clock is ahead of UTC at `ms`. */
function offsetMs(ms: number, timeZone: string): number {
  const w = wallClock(ms, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function dateParts(nightId: string): [number, number, number] {
  const [year, month, day] = nightId.split("-").map(Number) as [number, number, number];
  return [year, month, day];
}

/**
 * The instant the wall clock in `timeZone` shows `minutes` after midnight on `date`. In a
 * spring-forward gap the later instant is used; in a fall-back overlap the earlier one.
 */
function localInstant(date: string, minutes: number, timeZone: string): number {
  const [year, month, day] = dateParts(date);
  const guess = Date.UTC(year, month - 1, day, 0, minutes);
  const first = guess - offsetMs(guess, timeZone);
  const second = guess - offsetMs(first, timeZone);
  const w = wallClock(second, timeZone);
  const matches = w.day === day && w.hour * 60 + w.minute === minutes;
  return matches ? second : Math.max(first, second);
}

function addDays(date: string, days: number): string {
  const [year, month, day] = dateParts(date);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function cutoffMinutes(rules: NightRules): number {
  const minutes = clockMinutes(rules.cutoff);
  if (minutes === undefined) throw new Error(`not a night cutoff (HH:MM): ${rules.cutoff}`);
  return minutes;
}

/** True for a real calendar date written `YYYY-MM-DD`. */
export function isNightId(value: string): boolean {
  if (!NIGHT_ID_PATTERN.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function nightStartMs(nightId: string, rules: NightRules): number {
  return localInstant(nightId, cutoffMinutes(rules), rules.timeZone);
}

/** The time range a night covers. Throws on a malformed id. */
export function nightWindow(nightId: string, rules: NightRules): NightWindow {
  if (!isNightId(nightId)) throw new Error(`not a night id (YYYY-MM-DD): ${nightId}`);
  return {
    nightId,
    startMs: nightStartMs(nightId, rules),
    endMs: nightStartMs(addDays(nightId, 1), rules),
  };
}

/** The id of the night that `ms` belongs to. */
export function nightIdFor(ms: number, rules: NightRules): string {
  const w = wallClock(ms, rules.timeZone);
  let id = new Date(Date.UTC(w.year, w.month - 1, w.day)).toISOString().slice(0, 10);
  // Windows tile the timeline, so step to the one holding `ms` (at most one step either way).
  while (ms < nightStartMs(id, rules)) id = addDays(id, -1);
  while (ms >= nightStartMs(addDays(id, 1), rules)) id = addDays(id, 1);
  return id;
}

/** The night before or after `nightId` (`days` may be negative). */
export function shiftNight(nightId: string, days: number): string {
  return addDays(nightId, days);
}

/** `HH:MM` on the wall clock of `timeZone`. */
export function localClock(ms: number, timeZone: string): string {
  const w = wallClock(ms, timeZone);
  return `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`;
}

/** `YYYY-MM-DD HH:MM` on the wall clock of `timeZone`. */
export function localDateTime(ms: number, timeZone: string): string {
  const w = wallClock(ms, timeZone);
  const date = new Date(Date.UTC(w.year, w.month - 1, w.day)).toISOString().slice(0, 10);
  return `${date} ${localClock(ms, timeZone)}`;
}

/**
 * When the night ends for a local `HH:MM` end time: the first such time inside the night's window
 * (06:00 means the morning after the night started). Undefined for a malformed value.
 */
export function nightEndMs(
  window: NightWindow,
  end: string,
  rules: NightRules,
): number | undefined {
  const minutes = clockMinutes(end);
  if (minutes === undefined) return undefined;
  const sameDay = localInstant(window.nightId, minutes, rules.timeZone);
  return sameDay >= window.startMs
    ? sameDay
    : localInstant(addDays(window.nightId, 1), minutes, rules.timeZone);
}

function setting(env: Readonly<Record<string, string | undefined>>, name: string) {
  const raw = env[name]?.trim();
  return raw === undefined || raw === "" ? undefined : raw;
}

/**
 * Reads `NW_TIMEZONE` (IANA name, default UTC) and `NW_NIGHT_CUTOFF` (local `HH:MM`, default
 * 12:00). Throws with a clear message on a bad value. Empty values count as unset.
 */
export function readNightRules(env: Readonly<Record<string, string | undefined>>): NightRules {
  const timeZone = setting(env, "NW_TIMEZONE") ?? DEFAULT_NIGHT_RULES.timeZone;
  if (!isTimeZone(timeZone))
    throw new Error(
      `NW_TIMEZONE must be an IANA time zone name such as UTC or Asia/Kolkata, got "${timeZone}"`,
    );
  const cutoff = setting(env, "NW_NIGHT_CUTOFF") ?? DEFAULT_NIGHT_RULES.cutoff;
  if (clockMinutes(cutoff) === undefined)
    throw new Error(`NW_NIGHT_CUTOFF must be a local time HH:MM such as 12:00, got "${cutoff}"`);
  return { timeZone, cutoff };
}
