import { describe, expect, it } from "vitest";
import { DEFAULT_NIGHT_RULES, measureScaling, type NightRules } from "@night-watch/shared";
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
  escapeDiscord,
  maskAddresses,
  preview,
  redactUrl,
  safeHeadline,
  safeText,
  replaceUrls,
  stripLinks,
  stripMarkup,
  unlinkMarkdown,
  urlStart,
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

  it("keeps underscores inside names but drops underscore markup", () => {
    for (const name of ["ANTHROPIC_API_KEY", "NW_INTERNAL_TOKEN", "slow_down", "real_rush"]) {
      expect(safeText(`set ${name} now`)).toBe(`set ${name} now`);
      expect(safeHeadline(`${name} was used`)).toBe(`${name} was used`);
    }
    expect(safeText("an _emphasis_ and __bold__ word")).toBe("an emphasis and bold word");
    expect(safeHeadline("_lead trail_ x__y__z _ __ ___")).toBe("lead trail xyz");
    expect(safeText("(_a_) snake_ _case `NW_X` *b_c* é_ü 1_2")).toBe(
      "(a) snake case NW_X b_c é_ü 1_2",
    );
    expect(stripMarkup("a_b|c#d[e]\\f<g>h")).toBe("a_bcdefgh");
    expect(escapeDiscord("NW_INTERNAL_TOKEN")).toBe(String.raw`NW\_INTERNAL\_TOKEN`);
  });

  it("strips markup from 50,000 characters of adversarial text in linear time", () => {
    for (const unit of ["_", "a_", "_a_", "__a", "a_b "]) {
      const { ratio, scaledMs } = measureScaling(
        (size) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size),
        (text) => {
          stripMarkup(text);
          safeText(text);
        },
        50_000,
      );
      expect(ratio, JSON.stringify(unit)).toBeLessThan(8);
      expect(scaledMs, JSON.stringify(unit)).toBeLessThan(1_000);
    }
  });

  it("unlinks markdown exactly as the old link pattern did", () => {
    // The pattern unlinkMarkdown replaced (super-linear on input such as "[[[["), as the reference.
    const reference = (text: string) => text.replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1");
    const samples = [
      "see [this](https://x) and ![alt](img.png) done",
      "[a[b](c) [](x) [y]() !![z](w) ![q](",
      "[a\n[b](c) [d](e\nf) [g] (h) [i]j(k)",
      "no links [here] or (there) ] [ ) (",
      "[one](1)[two](2)![three](3)",
      "[x](y))) [[nested](n)] [open](unclosed",
      "",
    ];
    for (const sample of samples) expect(unlinkMarkdown(sample), sample).toBe(reference(sample));
    expect(unlinkMarkdown("![alt](x) and [text](y)")).toBe("alt and text");
  });

  it("finds bare URLs exactly as the old URL pattern did", () => {
    // The pattern replaceUrls replaced (super-linear on input such as "a.a.a."), as the reference.
    const reference = (text: string) =>
      text.replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi, (url) => `<${url}>`);
    const samples = [
      "go https://x.example/a?b=1 now",
      "WWW.Example.com and www. and www.x\tftp://h",
      '(https://in-parens) "http://quoted" x:https://after-colon',
      "_http://x 1http://y a+b.c-d://e git+ssh://h ://none http://",
      "a.b://c xwww.y .www.z é-http://u http://a\u00a0b",
      "line\nhttps://one\r\nwww.two\u2028three://x",
      "Ahttp://z h://y-www.q mailto:me www",
      "",
    ];
    for (const sample of samples)
      expect(
        replaceUrls(sample, (url) => `<${url}>`),
        sample,
      ).toBe(reference(sample));
    expect(urlStart("(https://x)")).toBe(1);
    expect(urlStart("plain")).toBe(-1);
  });

  it("strips links from 50,000 characters of adversarial text in linear time", () => {
    // Linear, not a fixed time limit: 4x the input may take up to 8x the time (a quadratic
    // regression takes 16x), so a slow shared CI runner can't fail it; 1 s is only a backstop.
    for (const unit of ["[", "![", "[](", "[a](", "[a]", "[\n](", "a."]) {
      const { ratio, scaledMs } = measureScaling(
        (size) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size),
        (text) => {
          unlinkMarkdown(text);
          stripLinks(text);
        },
        50_000,
      );
      expect(ratio, JSON.stringify(unit)).toBeLessThan(8);
      expect(scaledMs, JSON.stringify(unit)).toBeLessThan(1_000);
    }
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
