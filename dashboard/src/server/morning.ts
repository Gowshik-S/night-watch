/**
 * Reads the Reporter's `summary.json` for a night (`<NW_RUNS_DIR>/<night-id>/summary.json`, written
 * by agents/src/report/generate.ts). Read only; a missing, oversized or malformed file reads as null,
 * and every string is masked like the events are.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { maskDeep } from "../state/mask.js";
import { parseMorningSummary, type MorningSummary } from "../state/morning.js";

export const SUMMARY_FILE = "summary.json";
/** A real summary is a few kilobytes (the timeline is capped at 200 rows). */
export const MAX_SUMMARY_BYTES = 2 * 1024 * 1024;
const NIGHT_ID = /^\d{4}-\d{2}-\d{2}$/;

export function readMorningSummary(runsDir: string | null, nightId: string): MorningSummary | null {
  if (runsDir === null || !NIGHT_ID.test(nightId)) return null;
  const path = join(runsDir, nightId, SUMMARY_FILE);
  try {
    if (statSync(path).size > MAX_SUMMARY_BYTES) return null;
    const summary = parseMorningSummary(JSON.parse(readFileSync(path, "utf8")));
    if (summary?.night_id !== nightId) return null;
    return parseMorningSummary(maskDeep(summary));
  } catch {
    return null;
  }
}
