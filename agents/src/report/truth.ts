import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  trafficTruthLineSchema,
  type ExpectedVerdict,
  type TrafficPattern,
} from "@night-watch/shared";

/**
 * The traffic script's ground truth (`traffic-truth.jsonl`). Only the Reporter reads it, after the
 * fact, to score the night; the deciding agents never see it.
 */
export const TRUTH_FILE = "traffic-truth.jsonl";

export interface Wave {
  readonly waveId: string;
  readonly pattern: TrafficPattern;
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

/** When the last wave ended, if every wave has ended; undefined while one is still running. */
export function lastWaveEndedMs(truth: TruthData): number | undefined {
  if (truth.waves.length === 0) return undefined;
  let last = 0;
  for (const wave of truth.waves) {
    if (wave.endMs === undefined) return undefined;
    last = Math.max(last, wave.endMs);
  }
  return last;
}
