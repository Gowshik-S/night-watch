import { TRAFFIC_PATTERNS } from "@night-watch/shared";
import { describe, expect, it } from "vitest";
import {
  AddressPool,
  BROWSER_AGENTS,
  FLOOD_REQUESTS_PER_INTENSITY,
  MIXED_ADDRESS,
  SCANNER_AGENT,
  SCANNER_PATHS,
  SCRIPT_AGENTS,
  planWave,
  requestCount,
  type WavePlan,
} from "./patterns.js";
import { createRng, deriveSeed } from "./rng.js";

const options = { durationMs: 180_000, intensity: 2 };
const plan = (pattern: (typeof TRAFFIC_PATTERNS)[number], seed = 42): WavePlan =>
  planWave(pattern, createRng(seed), options);

const DOC_ADDRESS = /^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/;

describe("rng", () => {
  it("is deterministic per seed and stays in range", () => {
    const a = createRng(7);
    const b = createRng(7);
    const values = Array.from({ length: 20 }, () => a.next());
    expect(values).toEqual(Array.from({ length: 20 }, () => b.next()));
    expect(values.every((v) => v >= 0 && v < 1)).toBe(true);
    const rng = createRng(1);
    for (let i = 0; i < 100; i += 1) {
      const n = rng.int(3, 5);
      expect(n >= 3 && n <= 5).toBe(true);
    }
    expect(rng.hex(10)).toMatch(/^[0-9a-f]{10}$/);
    expect(typeof rng.chance(0.5)).toBe("boolean");
    expect(() => rng.pick([])).toThrow(/empty/);
  });

  it("derives different seeds for different labels", () => {
    expect(deriveSeed(1, "a")).toBe(deriveSeed(1, "a"));
    expect(deriveSeed(1, "a")).not.toBe(deriveSeed(1, "b"));
    expect(deriveSeed(1, "a")).not.toBe(deriveSeed(2, "a"));
  });
});

describe("traffic patterns", () => {
  it("plans the same wave for the same seed and a different one for another seed", () => {
    for (const pattern of TRAFFIC_PATTERNS) {
      expect(plan(pattern, 1)).toEqual(plan(pattern, 1));
      expect(plan(pattern, 1)).not.toEqual(plan(pattern, 2));
    }
  });

  it("student-rush: many browser visitors behind one shared address on full journeys", () => {
    const wave = plan("student-rush");
    expect(wave.visitors).toHaveLength(12);
    expect(wave.address).toMatch(DOC_ADDRESS);
    expect(new Set(wave.visitors.map((v) => v.visitorId)).size).toBe(12);
    for (const visitor of wave.visitors) {
      expect(visitor.address).toBe(wave.address);
      expect(visitor.userAgent).toMatch(/^Mozilla\/5\.0 \(/);
      expect(visitor.startMs).toBeLessThanOrEqual(options.durationMs * 0.6);
      expect(visitor.requests.slice(0, 5).map((r) => `${r.method} ${r.path}`)).toEqual([
        "GET /shops",
        "POST /auth/register",
        "POST /auth/login",
        "POST /upload",
        "POST /orders",
      ]);
      expect(visitor.requests[3]?.pdf?.bytes).toBeGreaterThan(0);
      expect(visitor.requests[1]?.json).toEqual(visitor.requests[2]?.json);
      expect(visitor.requests.slice(1).every((r) => r.delayMs > 0)).toBe(true);
    }
  });

  it("student-rush: shrinks think time for short waves", () => {
    const short = planWave("student-rush", createRng(3), { durationMs: 1_800, intensity: 1 });
    const longest = Math.max(...short.visitors.flatMap((v) => v.requests.map((r) => r.delayMs)));
    expect(longest).toBeLessThanOrEqual(200);
  });

  it("bot-flood: one visitor hammering one cheap path with no pauses, thousands of times", () => {
    const wave = plan("bot-flood");
    expect(wave.visitors).toHaveLength(1);
    const [bot] = wave.visitors;
    expect([...SCRIPT_AGENTS, ...BROWSER_AGENTS]).toContain(bot?.userAgent);
    expect(bot?.requests).toHaveLength(2 * FLOOD_REQUESTS_PER_INTENSITY);
    // At the default intensity (3) a flood plans thousands of requests.
    expect(
      requestCount(planWave("bot-flood", createRng(1), { durationMs: 60_000, intensity: 3 })),
    ).toBe(3000);
    expect(
      bot?.requests.every((r) => r.method === "GET" && r.path === "/shops" && r.delayMs === 0),
    ).toBe(true);
  });

  it("bot-flood and scanner: some send browser user agents, so no single header rule catches all", () => {
    const agents = (pattern: "bot-flood" | "scanner") =>
      new Set(
        Array.from({ length: 40 }, (_, seed) => plan(pattern, seed).visitors[0]?.userAgent ?? ""),
      );
    const flood = [...agents("bot-flood")];
    expect(flood.some((a) => (BROWSER_AGENTS as readonly string[]).includes(a))).toBe(true);
    expect(flood.some((a) => (SCRIPT_AGENTS as readonly string[]).includes(a))).toBe(true);
    const scan = [...agents("scanner")];
    expect(scan).toContain(SCANNER_AGENT);
    expect(scan.some((a) => (BROWSER_AGENTS as readonly string[]).includes(a))).toBe(true);
  });

  it("address pool: documentation ranges only, every range used, never the same address twice", () => {
    const pool = new AddressPool(createRng(5));
    const addresses = Array.from({ length: AddressPool.SIZE }, () => pool.next());
    expect(addresses.every((a) => DOC_ADDRESS.test(a))).toBe(true);
    expect(new Set(addresses).size).toBe(AddressPool.SIZE);
    expect(new Set(addresses.map((a) => a.split(".").slice(0, -1).join("."))).size).toBe(3);
    // Once all are used, the pool starts over rather than failing.
    expect(pool.next()).toMatch(DOC_ADDRESS);
  });

  it("scanner: probes known secret files first, then guesses admin paths", () => {
    const wave = plan("scanner");
    const [scanner] = wave.visitors;
    const paths = scanner?.requests.map((r) => r.path) ?? [];
    expect(paths.slice(0, SCANNER_PATHS.length)).toEqual([...SCANNER_PATHS]);
    expect(paths).toEqual(
      expect.arrayContaining(["/.env", "/wp-admin", "/backup.sql", "/phpmyadmin", "/.git/config"]),
    );
    expect(paths).toHaveLength(SCANNER_PATHS.length + 10);
    expect(paths.slice(SCANNER_PATHS.length).every((p) => p.startsWith("/"))).toBe(true);
    expect(scanner?.requests.every((r) => r.method === "GET")).toBe(true);
  });

  it("password-guessing: many logins against many usernames", () => {
    const wave = plan("password-guessing");
    const requests = wave.visitors[0]?.requests ?? [];
    expect(requests).toHaveLength(80);
    expect(requests.every((r) => r.method === "POST" && r.path === "/auth/login")).toBe(true);
    const usernames = new Set(requests.map((r) => r.json?.username));
    expect(usernames.size).toBeGreaterThan(20);
    expect(usernames.has("admin")).toBe(true);
  });

  it("quiet: a few visitors, each from its own address", () => {
    const wave = plan("quiet");
    expect(wave.address).toBe(MIXED_ADDRESS);
    expect(wave.visitors).toHaveLength(4);
    for (const visitor of wave.visitors) {
      expect(visitor.address).toMatch(DOC_ADDRESS);
      expect(visitor.requests[0]).toMatchObject({ method: "GET", path: "/shops" });
      expect(visitor.requests.length).toBeLessThanOrEqual(2);
    }
    expect(requestCount(wave)).toBe(wave.visitors.reduce((n, v) => n + v.requests.length, 0));
  });
});
