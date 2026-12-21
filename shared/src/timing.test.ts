import { describe, expect, it } from "vitest";
import { measureScaling } from "./timing.js";

/** A fake clock that a task moves forward by the time it "takes". */
function fakeClock() {
  let ms = 0;
  return {
    now: () => ms,
    spend: (amount: number) => {
      ms += amount;
    },
  };
}

describe("measureScaling", () => {
  it("tells linear from quadratic work, whatever the machine's speed", () => {
    for (const msPerUnit of [0.001, 0.01]) {
      const clock = fakeClock();
      const linear = measureScaling(
        (size) => size,
        (size) => {
          clock.spend(size * msPerUnit);
        },
        1_000,
        { now: clock.now },
      );
      expect(linear.ratio).toBeCloseTo(4);
      const quadratic = measureScaling(
        (size) => size,
        (size) => {
          clock.spend(size * size * msPerUnit);
        },
        1_000,
        { now: clock.now },
      );
      expect(quadratic.ratio).toBeCloseTo(16);
    }
  });

  it("keeps the fastest of several runs, so one slow run doesn't count", () => {
    const clock = fakeClock();
    const extra = [50, 50, 0, 0, 50, 50];
    const result = measureScaling(
      (size) => size,
      (size) => {
        clock.spend(size + (extra.shift() ?? 0));
      },
      10,
      { now: clock.now, factor: 2, runs: 3 },
    );
    expect(result).toEqual({ baseMs: 10, scaledMs: 20, ratio: 2 });
  });

  it("divides by at least the floor, so a near-zero base time can't inflate the ratio", () => {
    const clock = fakeClock();
    const result = measureScaling(
      (size) => size,
      (size) => {
        clock.spend(size === 1 ? 0.01 : 0.5);
      },
      1,
      { now: clock.now },
    );
    expect(result.baseMs).toBeCloseTo(0.01);
    expect(result.scaledMs).toBeCloseTo(0.5);
    expect(result.ratio).toBeCloseTo(0.5);
  });

  it("measures real work with the default clock", () => {
    const result = measureScaling(
      (size) => "a".repeat(size),
      (text) => text.split("").length,
      1_000,
    );
    expect(result.baseMs).toBeGreaterThanOrEqual(0);
    expect(result.scaledMs).toBeGreaterThanOrEqual(0);
  });

  it("refuses runs below one and factors of one or less", () => {
    const task = () => undefined;
    expect(() => measureScaling((n) => n, task, 1, { runs: 0 })).toThrow(/runs/);
    expect(() => measureScaling((n) => n, task, 1, { factor: 1 })).toThrow(/factor/);
  });
});
