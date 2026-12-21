import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestLogLine } from "@night-watch/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildShopApp } from "./app.js";
import { readConfig } from "./config.js";
import { LimitStore } from "./limits.js";
import {
  MAX_FORWARDED_HOPS,
  PublicMode,
  clientAddress,
  forwardedHops,
  isPrivateIp,
  normaliseIp,
  parseAddressList,
} from "./public-mode.js";
import type { UnsequencedLine } from "./request-log.js";
import { startShop } from "./server.js";
import { UserStore } from "./users.js";

/** Documentation addresses (RFC 5737 / 3849): never real hosts. */
const PUBLIC = "203.0.113.7";
const OTHER_PUBLIC = "198.51.100.9";
const CADDY = "172.30.80.10";
const DOCKER_GATEWAY = "172.30.80.1";
const SALT = "unit-test-salt-0123456789";
const BROWSER = "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0";

describe("address helpers", () => {
  it("normalises addresses and rejects anything else", () => {
    expect(normaliseIp(" ::FFFF:192.0.2.1 ")).toBe("192.0.2.1");
    expect(normaliseIp("2001:DB8::1")).toBe("2001:db8::1");
    expect(normaliseIp("::ffff:zz")).toBeUndefined();
    expect(normaliseIp("unknown")).toBeUndefined();
    expect(normaliseIp(undefined)).toBeUndefined();
  });

  it("parses address lists with CIDR ranges and refuses bad entries", () => {
    const list = parseAddressList(` ${CADDY}, 10.1.0.0/16,,2001:db8::/32 `);
    expect(list.check(CADDY)).toBe(true);
    expect(list.check("10.1.2.3")).toBe(true);
    expect(list.check("2001:db8::5", "ipv6")).toBe(true);
    expect(list.check("10.2.0.1")).toBe(false);
    expect(() => parseAddressList("caddy")).toThrow(/not an IP/);
    expect(() => parseAddressList("10.0.0.0/33")).toThrow(/bad prefix/);
    expect(() => parseAddressList("10.0.0.0/x")).toThrow(/bad prefix/);
    expect(() => parseAddressList("::1/129")).toThrow(/bad prefix/);
  });

  it("knows private ranges", () => {
    for (const ip of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "::1", "fd00::1"])
      expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of [PUBLIC, "172.32.0.1", "100.64.0.1", "2001:db8::1"])
      expect(isPrivateIp(ip), ip).toBe(false);
  });

  it("splits X-Forwarded-For, keeping the last hops", () => {
    expect(forwardedHops(undefined)).toEqual([]);
    expect(forwardedHops(["a, b", " c "])).toEqual(["a", "b", "c"]);
    const many = Array.from({ length: 30 }, (_, i) => `10.0.0.${String(i)}`).join(",");
    expect(forwardedHops(many)).toHaveLength(MAX_FORWARDED_HOPS);
    expect(forwardedHops(many).at(-1)).toBe("10.0.0.29");
  });
});

describe("clientAddress", () => {
  const trusted = parseAddressList(`127.0.0.1,::1,${CADDY}`);

  it("uses the socket address when the peer is not a trusted proxy", () => {
    expect(clientAddress(PUBLIC, "10.0.0.1", trusted)).toBe(PUBLIC);
    expect(clientAddress(DOCKER_GATEWAY, PUBLIC, trusted)).toBe(DOCKER_GATEWAY);
    expect(clientAddress(undefined, PUBLIC, trusted)).toBeUndefined();
  });

  it("takes the rightmost untrusted hop behind a trusted proxy", () => {
    expect(clientAddress(CADDY, PUBLIC, trusted)).toBe(PUBLIC);
    // Hops to the left were written by the client: spoofed loopback is ignored.
    expect(clientAddress(CADDY, `127.0.0.1, 10.0.0.1, ${PUBLIC}`, trusted)).toBe(PUBLIC);
    expect(clientAddress(`::ffff:${CADDY}`, `${OTHER_PUBLIC}, ${PUBLIC}, ${CADDY}`, trusted)).toBe(
      PUBLIC,
    );
    expect(clientAddress(CADDY, undefined, trusted)).toBe(CADDY);
    expect(clientAddress(CADDY, `${PUBLIC}, garbage`, trusted)).toBe(CADDY);
  });
});

describe("PublicMode.identify", () => {
  const mode = PublicMode.from(`127.0.0.1,::1,${CADDY}`, SALT);

  it("lets drills from loopback or a private network keep their headers", () => {
    expect(mode.identify("127.0.0.1", undefined, "browser")).toBeUndefined();
    expect(mode.identify(DOCKER_GATEWAY, undefined, "script")).toBeUndefined();
    expect(mode.isDrillClient(undefined)).toBe(false);
  });

  it("derives a stable pseudonymous identity for internet visitors", () => {
    const first = mode.identify(CADDY, PUBLIC, "browser");
    expect(first?.address).toMatch(/^ip-[0-9a-f]{16}$/);
    expect(first?.visitorId).toMatch(/^pv-[0-9a-f]{16}$/);
    expect(mode.identify(CADDY, PUBLIC, "browser")).toEqual(first);
    const script = mode.identify(CADDY, PUBLIC, "script");
    expect(script?.address).toBe(first?.address);
    expect(script?.visitorId).not.toBe(first?.visitorId);
    expect(mode.identify(CADDY, OTHER_PUBLIC, "browser")?.address).not.toBe(first?.address);
    expect(JSON.stringify(first)).not.toContain(PUBLIC);
    // A different salt gives different IDs.
    expect(PublicMode.from(CADDY, `${SALT}-2`).identify(CADDY, PUBLIC, "browser")).not.toEqual(
      first,
    );
  });

  it("never treats the proxy itself as a drill client", () => {
    expect(mode.identify(CADDY, undefined, "browser")?.visitorId).toMatch(/^pv-/);
    expect(mode.identify(CADDY, "not-an-ip", "browser")?.visitorId).toMatch(/^pv-/);
  });
});

describe("public mode in the shop", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function setup(publicMode: PublicMode | undefined) {
    const lines: RequestLogLine[] = [];
    const limits = new LimitStore({ slowDownMax: 1, slowDownWindowMs: 60_000 });
    const app = buildShopApp({
      limits,
      bootId: "0123456789abcdef",
      users: await UserStore.create(),
      uploadMaxBytes: 1024,
      publicMode,
      requestLog: {
        write: (line: UnsequencedLine) => {
          const full = { ...line, boot_id: "0123456789abcdef", seq: lines.length };
          lines.push(full);
          return full;
        },
      },
    });
    apps.push(app);
    return { app, lines, limits };
  }

  const spoofed = {
    "x-visitor-id": "v-spoofed",
    "x-address-group": "group-spoofed",
    "x-forwarded-for": "127.0.0.1",
    "user-agent": BROWSER,
  };

  it("ignores spoofed visitor, address and forwarding headers from a public address", async () => {
    const { app, lines } = await setup(PublicMode.from(`127.0.0.1,::1,${CADDY}`, SALT));
    await app.inject({ method: "GET", url: "/shops", headers: spoofed, remoteAddress: PUBLIC });
    await app.inject({ method: "GET", url: "/shops", headers: spoofed, remoteAddress: PUBLIC });
    const [first, second] = lines;
    expect(first?.visitor_id).toMatch(/^pv-/);
    expect(first?.address).toMatch(/^ip-/);
    expect(second?.visitor_id).toBe(first?.visitor_id);
    expect(JSON.stringify(lines)).not.toMatch(/spoofed|203\.0\.113/);
  });

  it("ignores spoofed headers sent through Caddy, using the address Caddy saw", async () => {
    const { app, lines } = await setup(PublicMode.from(`127.0.0.1,::1,${CADDY}`, SALT));
    await app.inject({
      method: "GET",
      url: "/shops",
      headers: { ...spoofed, "x-forwarded-for": `10.0.0.1, ${PUBLIC}` },
      remoteAddress: CADDY,
    });
    await app.inject({ method: "GET", url: "/shops", headers: spoofed, remoteAddress: PUBLIC });
    expect(lines[0]?.visitor_id).toMatch(/^pv-/);
    expect(lines[0]?.visitor_id).toBe(lines[1]?.visitor_id);
  });

  it("limits a public visitor by its derived ID, whatever header it sends", async () => {
    const { app, lines, limits } = await setup(PublicMode.from(CADDY, SALT));
    await app.inject({ method: "GET", url: "/shops", headers: spoofed, remoteAddress: PUBLIC });
    const id = lines[0]?.visitor_id ?? "";
    limits.apply(id, {
      action_id: "act-public",
      kind: "slow_down",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const statuses: number[] = [];
    for (const visitor of ["a", "b", "c"]) {
      const headers = { ...spoofed, "x-visitor-id": `v-${visitor}` };
      const res = await app.inject({
        method: "GET",
        url: "/shops",
        headers,
        remoteAddress: PUBLIC,
      });
      statuses.push(res.statusCode);
    }
    expect(statuses).toEqual([200, 429, 429]);
  });

  it("keeps the traffic generator's headers for drills from loopback and private addresses", async () => {
    const { app, lines } = await setup(PublicMode.from(`127.0.0.1,::1,${CADDY}`, SALT));
    const drill = { "x-visitor-id": "v-drill", "x-address-group": "203.0.113.50" };
    await app.inject({ method: "GET", url: "/shops", headers: drill });
    await app.inject({
      method: "GET",
      url: "/shops",
      headers: drill,
      remoteAddress: DOCKER_GATEWAY,
    });
    expect(lines.map((l) => [l.visitor_id, l.address])).toEqual([
      ["v-drill", "203.0.113.50"],
      ["v-drill", "203.0.113.50"],
    ]);
  });

  it("trusts the headers as before when public mode is off", async () => {
    const { app, lines } = await setup(undefined);
    await app.inject({ method: "GET", url: "/shops", headers: spoofed, remoteAddress: PUBLIC });
    expect(lines[0]).toMatchObject({ visitor_id: "v-spoofed", address: "group-spoofed" });
  });
});

describe("public mode in the running shop", () => {
  it("starts in public mode and still keeps a drill's headers from this machine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nw-public-"));
    const shop = await startShop(
      readConfig({ PORT: "0", HOST: "127.0.0.1", NW_LOG_DIR: dir, NW_PUBLIC_MODE: "true" }),
    );
    try {
      const res = await fetch(`${shop.publicUrl}/shops`, {
        headers: { "x-visitor-id": "v-drill" },
      });
      expect(res.status).toBe(200);
    } finally {
      await shop.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("public mode settings", () => {
  it("is off by default and trusts only loopback as a proxy", () => {
    const config = readConfig({});
    expect(config.publicMode).toBe(false);
    expect(config.trustedProxies).toBe("127.0.0.1,::1");
    expect(config.publicIdSalt).toBeUndefined();
  });

  it("reads the public mode, proxies and salt, refusing a bad proxy list", () => {
    const config = readConfig({
      NW_PUBLIC_MODE: "true",
      NW_TRUSTED_PROXIES: CADDY,
      NW_PUBLIC_ID_SALT: SALT,
    });
    expect(config).toMatchObject({ publicMode: true, trustedProxies: CADDY, publicIdSalt: SALT });
    expect(() => readConfig({ NW_TRUSTED_PROXIES: "caddy" })).toThrow();
    expect(() => readConfig({ NW_PUBLIC_MODE: "yes" })).toThrow();
    expect(() => readConfig({ NW_PUBLIC_ID_SALT: "short" })).toThrow();
  });
});
