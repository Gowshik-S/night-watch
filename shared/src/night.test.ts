import { describe, expect, it } from "vitest";
import {
  DEFAULT_NIGHT_RULES,
  clockMinutes,
  isNightId,
  isTimeZone,
  localClock,
  localDateTime,
  nightEndMs,
  nightIdFor,
  nightWindow,
  readNightRules,
  shiftNight,
  type NightRules,
} from "./night.js";

const at = (iso: string) => Date.parse(iso);
const UTC = DEFAULT_NIGHT_RULES;
const KOLKATA: NightRules = { timeZone: "Asia/Kolkata", cutoff: "12:00" };
const NEW_YORK: NightRules = { timeZone: "America/New_York", cutoff: "12:00" };

describe("nights in UTC (the default)", () => {
  it("runs from noon to noon", () => {
    expect(nightIdFor(at("2026-12-17T12:00:00Z"), UTC)).toBe("2026-12-17");
    expect(nightIdFor(at("2026-12-18T11:59:59Z"), UTC)).toBe("2026-12-17");
    expect(nightIdFor(at("2026-12-18T12:00:00Z"), UTC)).toBe("2026-12-18");
    expect(nightWindow("2026-12-17", UTC)).toEqual({
      nightId: "2026-12-17",
      startMs: at("2026-12-17T12:00:00Z"),
      endMs: at("2026-12-18T12:00:00Z"),
    });
  });

  it("rejects malformed ids and dates that don't exist", () => {
    expect(isNightId("2026-02-30")).toBe(false);
    expect(isNightId("yesterday")).toBe(false);
    expect(() => nightWindow("2026-13-01", UTC)).toThrow(/night id/);
    expect(() => nightWindow("2026-12-17", { timeZone: "UTC", cutoff: "noon" })).toThrow(/cutoff/);
  });
});

describe("nights in UTC+5:30", () => {
  it("keeps the whole Indian evening in one night", () => {
    // 17:30 IST is 12:00 UTC: with a UTC cutoff the evening would be split in two.
    expect(nightIdFor(at("2026-12-17T11:00:00Z"), KOLKATA)).toBe("2026-12-17"); // 16:30 IST
    expect(nightIdFor(at("2026-12-17T13:00:00Z"), KOLKATA)).toBe("2026-12-17"); // 18:30 IST
    expect(nightIdFor(at("2026-12-17T21:00:00Z"), KOLKATA)).toBe("2026-12-17"); // 02:30 IST
    expect(nightIdFor(at("2026-12-18T06:29:59Z"), KOLKATA)).toBe("2026-12-17"); // 11:59 IST
    expect(nightIdFor(at("2026-12-18T06:30:00Z"), KOLKATA)).toBe("2026-12-18"); // 12:00 IST
    expect(nightWindow("2026-12-17", KOLKATA)).toEqual({
      nightId: "2026-12-17",
      startMs: at("2026-12-17T06:30:00Z"),
      endMs: at("2026-12-18T06:30:00Z"),
    });
  });

  it("honours another cutoff and shows local times", () => {
    const evening: NightRules = { timeZone: "Asia/Kolkata", cutoff: "18:00" };
    expect(nightIdFor(at("2026-12-17T12:29:00Z"), evening)).toBe("2026-12-16"); // 17:59 IST
    expect(nightIdFor(at("2026-12-17T12:30:00Z"), evening)).toBe("2026-12-17");
    expect(localClock(at("2026-12-17T21:00:00Z"), "Asia/Kolkata")).toBe("02:30");
    expect(localDateTime(at("2026-12-17T21:00:00Z"), "Asia/Kolkata")).toBe("2026-12-18 02:30");
  });

  it("finds the night's end time on the morning after", () => {
    const window = nightWindow("2026-12-17", KOLKATA);
    expect(nightEndMs(window, "06:00", KOLKATA)).toBe(at("2026-12-18T00:30:00Z"));
    expect(nightEndMs(window, "23:00", KOLKATA)).toBe(at("2026-12-17T17:30:00Z"));
    expect(nightEndMs(window, "6am", KOLKATA)).toBeUndefined();
  });
});

describe("nights in a zone with daylight saving time", () => {
  it("is 23 hours long when the clocks go forward and 25 when they go back", () => {
    const spring = nightWindow("2026-03-07", NEW_YORK);
    expect(spring.startMs).toBe(at("2026-03-07T17:00:00Z")); // 12:00 EST
    expect(spring.endMs).toBe(at("2026-03-08T16:00:00Z")); // 12:00 EDT
    const autumn = nightWindow("2026-10-31", NEW_YORK);
    expect(autumn.endMs - autumn.startMs).toBe(25 * 60 * 60 * 1000);
  });

  it("gives every instant exactly one night, across the change", () => {
    for (let ms = at("2026-03-07T00:00:00Z"); ms < at("2026-03-10T00:00:00Z"); ms += 15 * 60_000) {
      const window = nightWindow(nightIdFor(ms, NEW_YORK), NEW_YORK);
      expect(ms >= window.startMs && ms < window.endMs).toBe(true);
    }
  });

  it("uses the later instant when the cutoff falls in the skipped hour", () => {
    const gap: NightRules = { timeZone: "America/New_York", cutoff: "02:30" };
    expect(nightWindow("2026-03-08", gap).startMs).toBe(at("2026-03-08T07:30:00Z"));
    expect(nightIdFor(at("2026-03-08T07:29:00Z"), gap)).toBe("2026-03-07");
    expect(nightIdFor(at("2026-03-08T07:30:00Z"), gap)).toBe("2026-03-08");
  });
});

describe("settings", () => {
  it("reads the time zone and cutoff, defaulting to UTC noon", () => {
    expect(readNightRules({})).toEqual(UTC);
    expect(readNightRules({ NW_TIMEZONE: " ", NW_NIGHT_CUTOFF: "" })).toEqual(UTC);
    expect(readNightRules({ NW_TIMEZONE: "Asia/Kolkata", NW_NIGHT_CUTOFF: "18:30" })).toEqual({
      timeZone: "Asia/Kolkata",
      cutoff: "18:30",
    });
  });

  it("rejects unknown zones and malformed cutoffs", () => {
    expect(() => readNightRules({ NW_TIMEZONE: "Mars/Olympus" })).toThrow(/NW_TIMEZONE/);
    expect(() => readNightRules({ NW_NIGHT_CUTOFF: "25:00" })).toThrow(/NW_NIGHT_CUTOFF/);
    expect(isTimeZone("")).toBe(false);
    expect(clockMinutes("07:45")).toBe(465);
  });

  it("steps from night to night", () => {
    expect(shiftNight("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftNight("2026-03-01", -1)).toBe("2026-02-28");
  });
});
