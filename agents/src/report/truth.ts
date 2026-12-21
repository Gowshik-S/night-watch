import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  trafficTruthLineSchema,
  type ExpectedVerdict,
  type TruthPattern,
} from "@night-watch/shared";

/**
 * The traffic script's ground truth (`traffic-truth.jsonl`). Only the Reporter reads it, after the
 * fact, to score the night; the deciding agents never see it.
 */
export const TRUTH_FILE = "traffic-truth.jsonl";

export interface Wave {
  readonly waveId: string;
  /** A web traffic pattern or an SSH drill (`ssh-guessing`, `ssh-intruder`). */
  readonly pattern: TruthPattern;
  readonly expected: ExpectedVerdict;
  readonly address: string;
  readonly startMs: number;
  /** Undefined when the wave never wrote its `ended` line (the run was killed mid-wave). */
  readonly endMs: number | undefined;
  readonly visitorIds: readonly string[];
}

export interface TruthData {
  readonly waves: readonly Wave[];
  /** Lines that did not parse; kept as a count so a damaged file is visible in the report. */
  readonly badLines: number;
}

/** Pairs `started` and `ended` lines by wave id. Pure. */
export function parseTruth(text: string): TruthData {
  const waves = new Map<string, Wave>();
  let badLines = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let parsed;
    try {
      parsed = trafficTruthLineSchema.safeParse(JSON.parse(line));
    } catch {
      parsed = undefined;
    }
    if (parsed?.success !== true) {
      badLines += 1;
      continue;
    }
    const truth = parsed.data;
    const key = `${truth.run_id}/${truth.wave_id}`;
    const previous = waves.get(key);
    waves.set(key, {
      waveId: truth.wave_id,
      pattern: truth.pattern,
      expected: truth.expected_verdict,
      address: truth.address,
      startMs: Date.parse(truth.started_at),
      endMs: truth.event === "ended" ? Date.parse(truth.ended_at) : previous?.endMs,
      visitorIds: truth.event === "ended" ? truth.visitor_ids : (previous?.visitorIds ?? []),
    });
  }
  return { waves: [...waves.values()].sort((a, b) => a.startMs - b.startMs), badLines };
}

/** Reads the truth file from `dir`, or undefined when there is none. */
export function readTruth(dir: string | undefined): TruthData | undefined {
  if (dir === undefined) return undefined;
  const path = join(dir, TRUTH_FILE);
  if (!existsSync(path)) return undefined;
  return parseTruth(readFileSync(path, "utf8"));
}

/** Waves that overlap `[startMs, endMs]`; an unfinished wave counts as running until `nowMs`. */
export function wavesInRange(
  truth: TruthData,
  startMs: number,
  endMs: number,
  nowMs: number,
): Wave[] {
  return truth.waves.filter((w) => w.startMs < endMs && (w.endMs ?? nowMs) > startMs);
}

/** Waves that started inside `[startMs, endMs)`, so another night's waves never leak in. */
export function truthForWindow(
  truth: TruthData,
  window: { readonly startMs: number; readonly endMs: number },
): TruthData {
  return {
    badLines: truth.badLines,
    waves: truth.waves.filter((w) => w.startMs >= window.startMs && w.startMs < window.endMs),
  };
}

/** A wave the traffic script never closed counts as ended this long after it started. */
export const DEFAULT_MAX_WAVE_MS = 60 * 60_000;

/**
 * When the last of the night's waves ended, or undefined while one is still running (or the night
 * had none). Only waves that started inside `window` count, and an unfinished wave (the script was
 * killed mid-wave) counts as ended `maxWaveMs` after it started, so one lost `ended` line can't
 * hold the report back forever.
 */
export function lastWaveEndedMs(
  truth: TruthData,
  window: { readonly startMs: number; readonly endMs: number },
  nowMs: number,
  maxWaveMs: number = DEFAULT_MAX_WAVE_MS,
): number | undefined {
  const waves = truthForWindow(truth, window).waves;
  if (waves.length === 0) return undefined;
  let last = 0;
  for (const wave of waves) {
    const end = wave.endMs ?? wave.startMs + maxWaveMs;
    if (end > nowMs) return undefined;
    last = Math.max(last, end);
  }
  return last;
}
