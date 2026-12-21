import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_RPS,
  DEFAULT_TARGET,
  HARD_MAX_RPS,
  isInside,
  parseOptions,
} from "./options.js";
import { DEFAULT_TRUTH_DIR } from "./truth.js";

const seed = () => 99;

function run(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const result = parseOptions(argv, env, seed);
  if (result.kind !== "run") throw new Error(`expected options, got ${JSON.stringify(result)}`);
  return result.options;
}

function error(argv: string[], env: NodeJS.ProcessEnv = {}): string {
  const result = parseOptions(argv, env, seed);
  if (result.kind !== "error") throw new Error(`expected an error, got ${result.kind}`);
  return result.message;
}

describe("options", () => {
  it("has low, safe defaults and sizes the budget from the plan", () => {
    const options = run(["--pattern", "quiet"]);
    expect(options).toMatchObject({
      pattern: "quiet",
      schedule: false,
      intensity: 3,
      durationMs: 60_000,
      seed: 99,
      maxRps: DEFAULT_MAX_RPS,
      maxRequests: undefined,
      strict: false,
      concurrency: 10,
      truthDir: DEFAULT_TRUTH_DIR,
      allowRemote: false,
      sshDrill: undefined,
      sshTarget: { host: "127.0.0.1", port: 2222 },
    });
    expect(options.target.href).toBe(`${DEFAULT_TARGET}/`);
    expect(DEFAULT_TARGET).toBe("http://127.0.0.1:8080");
    expect(DEFAULT_MAX_RPS).toBeLessThanOrEqual(HARD_MAX_RPS);
  });

  it("reads every option and NW_TRUTH_DIR", () => {
    const options = run(
      [
        "--schedule",
        "--target=http://demo-shop:3000",
        "--intensity=7",
        "--duration=600",
        "--seed=5",
        "--max-rps=50",
        "--max-requests=100",
        "--strict",
        "--concurrency=4",
        "--allow-remote",
      ],
      { NW_TRUTH_DIR: "/var/lib/night-watch/truth", NW_LOG_DIR: "/var/log/night-watch" },
    );
    expect(options).toMatchObject({
      pattern: undefined,
      schedule: true,
      intensity: 7,
      durationMs: 600_000,
      seed: 5,
      maxRps: 50,
      maxRequests: 100,
      strict: true,
      concurrency: 4,
      truthDir: "/var/lib/night-watch/truth",
      allowRemote: true,
    });
    expect(run(["--pattern", "quiet", "--truth-dir", "out"], { NW_TRUTH_DIR: "x" }).truthDir).toBe(
      "out",
    );
  });

  it("never puts the truth file inside the request-log folder", () => {
    expect(error(["--pattern", "quiet"], { NW_LOG_DIR: "runs" })).toMatch(/inside the request-log/);
    expect(
      error(["--pattern", "quiet", "--truth-dir", "/var/log/nw/truth"], {
        NW_LOG_DIR: "/var/log/nw",
      }),
    ).toMatch(/inside the request-log/);
    expect(error(["--pattern", "quiet", "--truth-dir", "logs"])).toMatch(/inside the request-log/);
    expect(run(["--pattern", "quiet", "--truth-dir", "logs-truth"]).truthDir).toBe("logs-truth");
  });

  it("asks for help", () => {
    expect(parseOptions(["--help"], {}).kind).toBe("help");
  });

  it("reads SSH drills and their target, loopback or private only", () => {
    expect(run(["--pattern", "ssh-intruder", "--ssh-target", "10.0.0.5:22"])).toMatchObject({
      pattern: undefined,
      sshDrill: "ssh-intruder",
      sshTarget: { host: "10.0.0.5", port: 22 },
    });
    expect(run(["--pattern", "ssh-guessing", "--ssh-target", "[::1]:2222"]).sshTarget).toEqual({
      host: "::1",
      port: 2222,
    });
    expect(error(["--pattern", "ssh-guessing", "--ssh-target", "203.0.113.9:22"])).toMatch(
      /only go to loopback or private/,
    );
    expect(error(["--pattern", "ssh-guessing", "--ssh-target", "localhost:22"])).toMatch(/ip:port/);
    expect(error(["--pattern", "ssh-guessing", "--ssh-target", "127.0.0.1:0"])).toMatch(/ip:port/);
  });

  it("needs exactly one of --pattern or --schedule", () => {
    expect(error([])).toMatch(/exactly one/);
    expect(error(["--pattern", "quiet", "--schedule"])).toMatch(/exactly one/);
  });

  it("rejects bad values and unknown flags", () => {
    expect(error(["--pattern", "ddos"])).toMatch(/pattern/);
    expect(error(["--pattern", "quiet", "--intensity", "11"])).toMatch(/intensity/);
    expect(error(["--pattern", "quiet", "--max-rps", String(HARD_MAX_RPS + 1)])).toMatch(/max-rps/);
    expect(error(["--pattern", "quiet", "--max-requests", "0"])).toMatch(/max-requests/);
    expect(error(["--pattern", "quiet", "--target", "ftp://127.0.0.1"])).toMatch(/target/);
    expect(error(["--pattern", "quiet", "--nope"])).toMatch(/nope/);
    expect(error(["--pattern", "quiet", "--log-dir", "x"])).toMatch(/log-dir/);
  });

  it("checks folder nesting by resolved path", () => {
    expect(isInside("a/b", "a")).toBe(true);
    expect(isInside("a", "a")).toBe(true);
    expect(isInside("a/../b", "a")).toBe(false);
    expect(isInside("ab", "a")).toBe(false);
  });
});
