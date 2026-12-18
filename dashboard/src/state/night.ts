/**
 * Nights, with the same rules as the agents' run logs and morning report (`@night-watch/shared`):
 * a night ID is the local date a night started on, and a night runs from `NW_NIGHT_CUTOFF` to the
 * next cutoff in `NW_TIMEZONE` (default 12:00 UTC). `all` covers every event. Server side only: the
 * screen asks the server for `latest` instead of working nights out itself.
 */
import {
  DEFAULT_NIGHT_RULES,
  isNightId,
  nightIdFor as sharedNightIdFor,
  nightWindow as sharedNightWindow,
  type NightRules,
} from "@night-watch/shared";

export interface NightWindow {
  readonly nightId: string;
  readonly fromMs: number;
  /** Exclusive. */
  readonly toMs: number;
}

/** The window of a night ID, or null for an ID that is not a real date (or `all`). */
export function nightWindow(
  nightId: string,
  rules: NightRules = DEFAULT_NIGHT_RULES,
): NightWindow | null {
  if (nightId === "all") return { nightId, fromMs: 0, toMs: Number.MAX_SAFE_INTEGER };
  if (!isNightId(nightId)) return null;
  const window = sharedNightWindow(nightId, rules);
  return { nightId, fromMs: window.startMs, toMs: window.endMs };
}

/** The night an instant belongs to. */
export function nightIdFor(ms: number, rules: NightRules = DEFAULT_NIGHT_RULES): string {
  return sharedNightIdFor(ms, rules);
}
