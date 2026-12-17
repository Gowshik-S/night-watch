import type { TrafficPattern } from "@night-watch/shared";
import type { Rng } from "./rng.js";

export interface ScheduledWave {
  readonly pattern: TrafficPattern;
  /** When the wave starts, in milliseconds after the schedule starts. */
  readonly startMs: number;
  readonly durationMs: number;
  readonly intensity: number;
}

export interface ScheduleTimings {
  readonly minWaveMs: number;
  readonly maxWaveMs: number;
  readonly minGapMs: number;
  readonly maxGapMs: number;
}

/** Wave lengths and gaps for a schedule: 30 s to 5 min waves, 15 s to 3 min gaps, shrunk for short runs. */
export function scheduleTimings(totalMs: number): ScheduleTimings {
  const minWaveMs = Math.max(1, Math.min(30_000, Math.floor(totalMs / 4)));
  return {
    minWaveMs,
    maxWaveMs: Math.max(minWaveMs, Math.min(300_000, Math.floor(totalMs / 2))),
    minGapMs: Math.min(15_000, Math.floor(totalMs / 20)),
    maxGapMs: Math.min(180_000, Math.floor(totalMs / 8)),
  };
}

/** How often each pattern is picked; quiet traffic is the most common, as on a real night. */
const WEIGHTS: readonly (readonly [TrafficPattern, number])[] = [
  ["quiet", 3],
  ["student-rush", 2],
  ["bot-flood", 2],
  ["scanner", 2],
  ["password-guessing", 2],
];

function pickPattern(rng: Rng): TrafficPattern {
  const total = WEIGHTS.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = rng.next() * total;
  for (const [pattern, weight] of WEIGHTS) {
    roll -= weight;
    if (roll < 0) return pattern;
  }
  return "quiet";
}

/** A random but seeded sequence of waves with gaps, filling `totalMs`, so the night isn't predictable. */
export function planSchedule(
  rng: Rng,
  totalMs: number,
  intensity: number,
  timings: ScheduleTimings = scheduleTimings(totalMs),
): ScheduledWave[] {
  const waves: ScheduledWave[] = [];
  let at = rng.int(0, timings.minGapMs);
  while (at + timings.minWaveMs <= totalMs) {
    const durationMs = Math.min(rng.int(timings.minWaveMs, timings.maxWaveMs), totalMs - at);
    waves.push({
      pattern: pickPattern(rng),
      startMs: at,
      durationMs,
      intensity: Math.min(10, Math.max(1, intensity + rng.int(-1, 1))),
    });
    at += durationMs + rng.int(timings.minGapMs, timings.maxGapMs);
  }
  return waves;
}
