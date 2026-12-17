/**
 * A "night" is one run of the agents process family. Its id is the UTC date the night started on,
 * so it is the same before and after a crash: anything from 12:00 UTC on day D to 12:00 UTC on day
 * D+1 belongs to night D.
 */
export const NIGHT_ID_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** The hour (UTC) at which one night hands over to the next. */
export const NIGHT_CUTOFF_HOUR = 12;

export interface NightWindow {
  readonly nightId: string;
  readonly startMs: number;
  /** Exclusive. */
  readonly endMs: number;
}

/** The id of the night that `ms` belongs to. */
export function nightIdFor(ms: number): string {
  return new Date(ms - NIGHT_CUTOFF_HOUR * HOUR_MS).toISOString().slice(0, 10);
}

export function isNightId(value: string): boolean {
  if (!NIGHT_ID_PATTERN.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

/** The time range a night covers. Throws on a malformed id. */
export function nightWindow(nightId: string): NightWindow {
  if (!isNightId(nightId)) throw new Error(`not a night id (YYYY-MM-DD): ${nightId}`);
  const startMs = Date.parse(`${nightId}T00:00:00.000Z`) + NIGHT_CUTOFF_HOUR * HOUR_MS;
  return { nightId, startMs, endMs: startMs + DAY_MS };
}

/** `HH:MM` (UTC) for a report line. */
export function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16);
}

const END_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * When the night ends, for an `HH:MM` (UTC) end time: the first such time inside the night's window
 * (06:00 means the morning after the night started). Undefined for a malformed value.
 */
export function nightEndMs(window: NightWindow, end: string): number | undefined {
  const match = END_PATTERN.exec(end);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  const dayStart = window.startMs - NIGHT_CUTOFF_HOUR * HOUR_MS;
  const sameDay = dayStart + minutes * 60_000;
  return sameDay >= window.startMs ? sameDay : sameDay + DAY_MS;
}
