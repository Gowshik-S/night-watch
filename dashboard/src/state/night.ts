/**
 * Nights. A night ID is a date, `YYYY-MM-DD`: the night that starts that evening, counted from
 * 12:00 UTC that day to 12:00 UTC the next day. `all` covers every event.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const NOON_MS = 12 * 60 * 60 * 1000;
const NIGHT_ID = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface NightWindow {
  readonly nightId: string;
  readonly fromMs: number;
  /** Exclusive. */
  readonly toMs: number;
}

/** The window of a night ID, or null for an ID that is not a real date (or `all`). */
export function nightWindow(nightId: string): NightWindow | null {
  if (nightId === "all") return { nightId, fromMs: 0, toMs: Number.MAX_SAFE_INTEGER };
  const match = NIGHT_ID.exec(nightId);
  if (match === null) return null;
  const [, year, month, day] = match.map(Number) as [number, number, number, number];
  const start = Date.UTC(year, month - 1, day);
  const date = new Date(start);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return null;
  return { nightId, fromMs: start + NOON_MS, toMs: start + NOON_MS + DAY_MS };
}

/** The night an instant belongs to. */
export function nightIdFor(ms: number): string {
  return new Date(ms - NOON_MS).toISOString().slice(0, 10);
}
