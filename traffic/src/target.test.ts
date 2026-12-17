import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  bareHost,
  createPinnedFetch,
  isLoopbackAddress,
  pinnedLookup,
  resolveTarget,
  type LookupAll,
  type ResolvedAddress,
} from "./target.js";

/** A fake DNS: names map to addresses; anything else fails like a real miss. */
function fakeDns(table: Record<string, readonly ResolvedAddress[]>): {
  lookup: LookupAll;
  asked: string[];
} {
  const asked: string[] = [];
  return {
    asked,
    lookup: (host) => {
      asked.push(host);
      const found = table[host];
      if (found === undefined)
        return Promise.reject(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
      return Promise.resolve(found);
    },
  };
}

const v4 = (address: string): ResolvedAddress => ({ address, family: 4 });
const v6 = (address: string): ResolvedAddress => ({ address, family: 6 });

const dns = fakeDns({
  localhost: [v4("127.0.0.1"), v6("::1")],
  "app.localhost": [v4("127.0.0.1")],
  "evil.localhost": [v4("10.0.0.7")],
  quillprint: [v4("192.168.1.20")],
  "127.0.0.1.nip.io": [v4("127.0.0.1")],
  "10.0.0.5.nip.io": [v4("10.0.0.5")],
  "rebind.example": [v4("127.0.0.1"), v4("203.0.113.9")],
  "demo-shop": [v4("172.18.0.3")],
  "shop.example.com": [v4("198.51.100.30")],
  empty: [],
});

async function check(url: string, allowRemote = false) {
  return resolveTarget(new URL(url), allowRemote, dns.lookup);
}

describe("isLoopbackAddress", () => {
  it.each([
    ["127.0.0.1", true],
    ["127.255.1.2", true],
    ["::1", true],
    ["0.0.0.0", false],
    ["::", false],
    ["::ffff:7f00:1", false],
    ["::ffff:127.0.0.1", false],
    ["10.0.0.1", false],
    ["128.0.0.1", false],
    ["not an ip", false],
  ])("%s -> %s", (address, expected) => {
    expect(isLoopbackAddress(address)).toBe(expected);
  });
});

describe("resolveTarget", () => {
  it.each([
    ["http://127.0.0.1:8080", "127.0.0.1"],
    ["http://127.8.9.10", "127.8.9.10"],
    ["http://[::1]:3000", "::1"],
    ["http://2130706433", "127.0.0.1"],
    ["http://localhost:3000", "127.0.0.1"],
    ["http://app.localhost", "127.0.0.1"],
    ["http://127.0.0.1.nip.io", "127.0.0.1"],
  ])("accepts %s, pinned to %s", async (url, address) => {
    const result = await check(url);
    expect(result).toMatchObject({ kind: "ok", target: { address } });
  });

  it.each([
    ["http://0.0.0.0:3000", /0\.0\.0\.0/],
    ["http://[::]:3000", /resolves to ::,/],
    ["http://[::ffff:127.0.0.1]", /::ffff:7f00:1/],
    ["http://quillprint/", /192\.168\.1\.20/],
    ["http://evil.localhost", /10\.0\.0\.7/],
    ["http://10.0.0.5.nip.io", /10\.0\.0\.5/],
    ["http://rebind.example", /203\.0\.113\.9/],
    ["http://shop.example.com", /allow-remote/],
  ])("refuses %s", async (url, message) => {
    const result = await check(url);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toMatch(message);
  });

  it("refuses names that don't resolve or have no addresses", async () => {
    expect(await check("http://missing-host")).toEqual({
      kind: "error",
      message: "cannot resolve missing-host (ENOTFOUND)",
    });
    expect(await check("http://empty")).toEqual({
      kind: "error",
      message: "empty has no addresses",
    });
    const plain: LookupAll = () => Promise.reject(new Error("boom"));
    expect(await resolveTarget(new URL("http://x"), false, plain)).toEqual({
      kind: "error",
      message: "cannot resolve x",
    });
  });

  it("resolves single-label names instead of trusting them, except the exact Docker service", async () => {
    expect((await check("http://quillprint")).kind).toBe("error");
    expect(dns.asked).toContain("quillprint");
    expect(await check("http://demo-shop:3000")).toMatchObject({
      kind: "ok",
      target: { address: "172.18.0.3", family: 4 },
    });
    expect((await check("http://demo-shop2:3000")).kind).toBe("error");
  });

  it("allows a remote target only with --allow-remote, still pinned", async () => {
    expect(await check("https://shop.example.com", true)).toMatchObject({
      kind: "ok",
      target: { address: "198.51.100.30" },
    });
  });

  it("strips IPv6 brackets", () => {
    expect(bareHost(new URL("http://[::1]:80"))).toBe("::1");
    expect(bareHost(new URL("http://Example.COM"))).toBe("example.com");
  });
});

describe("pinned connections", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function server(status = 200): Promise<{ port: number; seen: IncomingHttpHeaders[] }> {
    const seen: IncomingHttpHeaders[] = [];
    const s: Server = createServer((req, res) => {
      seen.push(req.headers);
      req.resume();
      req.on("end", () => {
        res.writeHead(status, { "x-test": "yes" });
        res.end(status === 204 ? undefined : "hello");
      });
    });
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => s.close());
    return { port: (s.address() as AddressInfo).port, seen };
  }

  it("connects to the pinned address whatever the name, keeping the Host header", async () => {
    const { port, seen } = await server();
    const pinned = createPinnedFetch({ address: "127.0.0.1", family: 4 }, 2);
    cleanups.push(() => {
      pinned.close();
    });
    // `.invalid` never resolves (RFC 6761): only the pinned address can make this work.
    const url = new URL(`http://rebinding.invalid:${String(port)}/shops`);
    const response = await pinned.fetch(url, {
      method: "POST",
      headers: { "x-visitor-id": "v-1", "content-type": "application/json" },
      body: "{}",
      signal: new AbortController().signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-test")).toBe("yes");
    expect(await response.text()).toBe("hello");
    expect(seen[0]).toMatchObject({
      host: `rebinding.invalid:${String(port)}`,
      "x-visitor-id": "v-1",
    });
  });

  it("handles responses without a body and rejects when aborted or refused", async () => {
    const { port } = await server(204);
    const pinned = createPinnedFetch({ address: "127.0.0.1", family: 4 });
    cleanups.push(() => {
      pinned.close();
    });
    const empty = await pinned.fetch(new URL(`http://x.invalid:${String(port)}/`), {});
    expect(empty.status).toBe(204);
    const stop = new AbortController();
    stop.abort();
    await expect(
      pinned.fetch(new URL(`http://x.invalid:${String(port)}/`), { signal: stop.signal }),
    ).rejects.toThrow();
    await expect(pinned.fetch(new URL("http://x.invalid:1/"), {})).rejects.toThrow();
  });

  it("answers both single and all-address lookups with the pin", () => {
    const lookup = pinnedLookup({ address: "::1", family: 6 });
    const results: unknown[] = [];
    lookup("anything", { all: true }, (_error, addresses) => results.push(addresses));
    lookup("anything", {}, (_error, address, family) => results.push([address, family]));
    expect(results).toEqual([[{ address: "::1", family: 6 }], ["::1", 6]]);
  });
});
