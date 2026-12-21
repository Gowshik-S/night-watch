/** How a task's time grows when its input grows: see `measureScaling`. */
export interface Scaling {
  /** Fastest time for the base input, in milliseconds. */
  readonly baseMs: number;
  /** Fastest time for the input `factor` times larger, in milliseconds. */
  readonly scaledMs: number;
  /** `scaledMs / max(baseMs, floorMs)`: about `factor` when linear, `factor²` when quadratic. */
  readonly ratio: number;
}

export interface ScalingOptions {
  /** How much larger the second input is (4 by default). */
  readonly factor?: number;
  /** How many timings to take of each input, keeping the fastest (5 by default). */
  readonly runs?: number;
  /**
   * The smallest base time the ratio divides by (1 ms by default), so timer noise on a very fast
   * base run can't blow the ratio up.
   */
  readonly floorMs?: number;
  readonly now?: () => number;
}

/**
 * Times `task` on an input of `size` and on one `factor` times larger, keeping the fastest of
 * `runs` timings of each (taken in turn, so a busy moment on a shared machine slows both and the
 * fastest run is the least disturbed). Comparing the two shows whether the task is linear without
 * depending on how fast the machine is: a slow machine scales both times, a quadratic task does
 * not grow by `factor` but by `factor²`.
 */
export function measureScaling<T>(
  makeInput: (size: number) => T,
  task: (input: T) => unknown,
  size: number,
  options: ScalingOptions = {},
): Scaling {
  const { factor = 4, runs = 5, floorMs = 1, now = () => performance.now() } = options;
  if (!Number.isInteger(runs) || runs < 1)
    throw new Error("measureScaling: runs must be 1 or more");
  if (!(factor > 1)) throw new Error("measureScaling: factor must be above 1");
  const inputs = [makeInput(size), makeInput(Math.round(size * factor))];
  const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let run = 0; run < runs; run += 1) {
    inputs.forEach((input, i) => {
      const started = now();
      task(input);
      best[i] = Math.min(best[i] ?? Number.POSITIVE_INFINITY, now() - started);
    });
  }
  const [baseMs = 0, scaledMs = 0] = best;
  return { baseMs, scaledMs, ratio: scaledMs / Math.max(baseMs, floorMs) };
}
