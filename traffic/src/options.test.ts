import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_REQUESTS, DEFAULT_MAX_RPS, isLocalTarget, parseOptions } from "./options.js";

const seed = () => 99;

function run(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const result = parseOptions(argv, env, seed);
  if (result.kind !== "run") throw new Error(`expected options, got ${JSON.stringify(result)}`);
  return result.options;
}

function error(argv: string[]): string {
  const result = parseOptions(argv, {}, seed);
  if (result.kind !== "error") throw new Error(`expected an error, got ${result.kind}`);
  return result.message;
}

describe("options", () => {
  it("has low, safe defaults", () => {
    const options = run(["--pattern", "quiet"]);
    expect(options).toMatchObject({
      pattern: "quiet",
      schedule: false,
      intensity: 3,
      durationMs: 60_000,
      seed: 99,
      maxRps: DEFAULT_MAX_RPS,
      maxRequests: DEFAULT_MAX_REQUESTS,
      concurrency: 10,
      logDir: "logs",
    });
    expect(options.target.href).toBe("http://127.0.0.1:3000/");
  });

  it("reads every option and NW_LOG_DIR", () => {
    const options = run(
      [
        "--schedule",
        "--target=http://demo-shop:3000",
        "--intensity=7",
        "--duration=600",
        "--seed=5",
        "--max-rps=50",
        "--max-requests=100",
        "--concurrency=4",
      ],
      { NW_LOG_DIR: "/var/log/night-watch" },
    );
    expect(options).toMatchObject({
      pattern: undefined,
      schedule: true,
      intensity: 7,
      durationMs: 600_000,
      seed: 5,
      maxRps: 50,
      maxRequests: 100,
      concurrency: 4,
      logDir: "/var/log/night-watch",
    });
    expect(run(["--pattern", "quiet", "--log-dir", "out"], { NW_LOG_DIR: "x" }).logDir).toBe("out");
  });

  it("asks for help", () => {
    expect(parseOptions(["--help"], {}).kind).toBe("help");
  });

  it("needs exactly one of --pattern or --schedule", () => {
    expect(error([])).toMatch(/exactly one/);
    expect(error(["--pattern", "quiet", "--schedule"])).toMatch(/exactly one/);
  });

  it("rejects bad values and unknown flags", () => {
    expect(error(["--pattern", "ddos"])).toMatch(/pattern/);
    expect(error(["--pattern", "quiet", "--intensity", "11"])).toMatch(/intensity/);
    expect(error(["--pattern", "quiet", "--max-rps", "100000"])).toMatch(/max-rps/);
    expect(error(["--pattern", "quiet", "--target", "ftp://127.0.0.1"])).toMatch(/target/);
    expect(error(["--pattern", "quiet", "--nope"])).toMatch(/nope/);
  });

  it("refuses non-local targets unless --allow-remote is passed", () => {
    expect(error(["--pattern", "quiet", "--target", "https://shop.example.com"])).toMatch(
      /allow-remote/,
    );
    expect(error(["--pattern", "quiet", "--target", "http://198.51.100.7"])).toMatch(
      /allow-remote/,
    );
    expect(
      run(["--pattern", "quiet", "--target", "https://shop.example.com", "--allow-remote"]).target
        .host,
    ).toBe("shop.example.com");
  });

  it.each([
    ["http://localhost:3000", true],
    ["http://127.0.0.1", true],
    ["http://127.8.9.10", true],
    ["http://[::1]:3000", true],
    ["http://app.localhost", true],
    ["http://demo-shop:3000", true],
    ["http://example.com", false],
    ["http://10.0.0.5", false],
    ["http://2130706433", true],
  ])("treats %s as local: %s", (url, local) => {
    expect(isLocalTarget(new URL(url))).toBe(local);
  });
});
