import { describe, expect, it } from "vitest";
import { clock, isNightId, nightEndMs, nightIdFor, nightWindow } from "./night.js";
import { maskAddresses, preview, redactUrl, safeText } from "./privacy.js";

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

  it("never shows a webhook token", () => {
    expect(redactUrl("https://discord.com/api/webhooks/1/secret-token")).toBe("discord.com/…");
    expect(redactUrl("not a url")).toBe("(invalid url)");
  });
});

describe("night ids", () => {
  it("stay the same across a night, from noon to noon UTC", () => {
    expect(nightIdFor(Date.parse("2026-12-17T12:00:00Z"))).toBe("2026-12-17");
    expect(nightIdFor(Date.parse("2026-12-18T03:12:00Z"))).toBe("2026-12-17");
    expect(nightIdFor(Date.parse("2026-12-18T11:59:59Z"))).toBe("2026-12-17");
    expect(nightIdFor(Date.parse("2026-12-18T12:00:00Z"))).toBe("2026-12-18");
  });

  it("validate and map to a window", () => {
    expect(isNightId("2026-12-17")).toBe(true);
    expect(isNightId("2026-02-30")).toBe(false);
    expect(isNightId("../etc")).toBe(false);
    expect(() => nightWindow("17-12-2026")).toThrow(/not a night id/);
    const w = nightWindow("2026-12-17");
    expect(new Date(w.startMs).toISOString()).toBe("2026-12-17T12:00:00.000Z");
    expect(new Date(w.endMs).toISOString()).toBe("2026-12-18T12:00:00.000Z");
    expect(clock(w.startMs)).toBe("12:00");
  });

  it("place the end time on the right morning", () => {
    const w = nightWindow("2026-12-17");
    expect(new Date(nightEndMs(w, "06:00") ?? 0).toISOString()).toBe("2026-12-18T06:00:00.000Z");
    expect(new Date(nightEndMs(w, "23:30") ?? 0).toISOString()).toBe("2026-12-17T23:30:00.000Z");
    expect(nightEndMs(w, "6am")).toBeUndefined();
  });
});
