import { describe, expect, it } from "vitest";
import { DEFAULT_NIGHT_RULES, type NightRules } from "@night-watch/shared";
import {
  clock,
  isNightId,
  nightEndMs,
  nightIdFor,
  nightWindow,
  reportNightId,
  zonedClock,
} from "./night.js";
import {
  maskAddresses,
  preview,
  redactUrl,
  safeHeadline,
  safeText,
  stripLinks,
} from "./privacy.js";

const UTC = DEFAULT_NIGHT_RULES;
const KOLKATA: NightRules = { timeZone: "Asia/Kolkata", cutoff: "12:00" };

describe("masking", () => {
  it("masks the last octet of IPv4 addresses, documentation ranges included", () => {
    expect(maskAddresses("from 192.0.2.10 and 198.51.100.255, not 1.2.3")).toBe(
      "from 192.0.2.x and 198.51.100.x, not 1.2.3",
    );
  });

  it("masks IPv6 tails but leaves clock times alone", () => {
    expect(maskAddresses("2001:db8::1 at 03:12:45")).toBe("2001:db8:…:x at 03:12:45");
    expect(maskAddresses("2001:db8:85a3:0:0:8a2e:370:7334")).toBe("2001:db8:…:x");
  });

  it("keeps previews short and free of markup", () => {
    expect(preview("/.env`<b>|")).toBe("/.env??b??");
    expect(preview("a".repeat(50))).toHaveLength(32);
    expect(safeText("evidence *bold* | `code` from 203.0.113.9\n\nmore")).toBe(
      "evidence bold code from 203.0.113.x more",
    );
    expect(safeText("x".repeat(300), 10)).toHaveLength(10);
  });

  it("removes links from free text, keeping only allowed ones", () => {
    const pr = "https://github.com/example/night-watch/pull/7";
    expect(
      stripLinks(`see [this](https://evil.example/x) and ${pr} or www.evil.example`, new Set([pr])),
    ).toBe(`see this and ${pr} or (link removed)`);
    expect(safeText("click https://evil.example/a?b=1 now")).toBe("click (link removed) now");
    expect(safeHeadline("A calm night\n# [win](https://evil.example) **now**")).toBe(
      "A calm night win now",
    );
  });

  it("never shows a webhook token", () => {
    expect(redactUrl("https://discord.com/api/webhooks/1/secret-token")).toBe("discord.com/…");
    expect(redactUrl("not a url")).toBe("(invalid url)");
  });
});

describe("night ids", () => {
  it("stay the same across a night, from noon to noon UTC by default", () => {
    expect(nightIdFor(Date.parse("2026-12-17T12:00:00Z"), UTC)).toBe("2026-12-17");
    expect(nightIdFor(Date.parse("2026-12-18T03:12:00Z"), UTC)).toBe("2026-12-17");
    expect(nightIdFor(Date.parse("2026-12-18T11:59:59Z"), UTC)).toBe("2026-12-17");
    expect(nightIdFor(Date.parse("2026-12-18T12:00:00Z"), UTC)).toBe("2026-12-18");
  });

  it("follow the local time zone, so an Indian evening is one night", () => {
    // 17:30 and 18:30 IST: with a UTC cutoff these were two different nights.
    expect(nightIdFor(Date.parse("2026-12-17T12:00:00Z"), KOLKATA)).toBe("2026-12-17");
    expect(nightIdFor(Date.parse("2026-12-17T11:00:00Z"), KOLKATA)).toBe("2026-12-17");
    const w = nightWindow("2026-12-17", KOLKATA);
    expect(clock(w.startMs, w.rules.timeZone)).toBe("12:00");
    expect(zonedClock(w.startMs, w.rules.timeZone)).toBe("12:00 Asia/Kolkata");
    expect(new Date(nightEndMs(w, "06:00") ?? 0).toISOString()).toBe("2026-12-18T00:30:00.000Z");
  });

  it("honour NW_NIGHT_ID when it is a date, and only then", () => {
    const now = Date.parse("2026-12-18T03:00:00Z");
    expect(reportNightId("2026-12-01", now, UTC)).toBe("2026-12-01");
    expect(reportNightId("pull-the-plug", now, UTC)).toBe("2026-12-17");
    expect(reportNightId(undefined, now, UTC)).toBe("2026-12-17");
  });

  it("validate and map to a window", () => {
    expect(isNightId("2026-12-17")).toBe(true);
    expect(isNightId("2026-02-30")).toBe(false);
    expect(isNightId("../etc")).toBe(false);
    expect(() => nightWindow("17-12-2026", UTC)).toThrow(/not a night id/);
    const w = nightWindow("2026-12-17", UTC);
    expect(new Date(w.startMs).toISOString()).toBe("2026-12-17T12:00:00.000Z");
    expect(new Date(w.endMs).toISOString()).toBe("2026-12-18T12:00:00.000Z");
    expect(clock(w.startMs, "UTC")).toBe("12:00");
  });

  it("place the end time on the right morning", () => {
    const w = nightWindow("2026-12-17", UTC);
    expect(new Date(nightEndMs(w, "06:00") ?? 0).toISOString()).toBe("2026-12-18T06:00:00.000Z");
    expect(new Date(nightEndMs(w, "23:30") ?? 0).toISOString()).toBe("2026-12-17T23:30:00.000Z");
    expect(nightEndMs(w, "6am")).toBeUndefined();
  });
});
