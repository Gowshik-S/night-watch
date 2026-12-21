import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sshLogLineSchema, trafficTruthLineSchema } from "@night-watch/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The drill runs against the real decoy, from its sources (the traffic package never imports it).
import type { RunningSshTrap } from "../../ssh-trap/src/index.js";
import {
  cleanTempDirs,
  startTestTrap,
  tempDir,
  testEnv,
} from "../../ssh-trap/src/testing/client.js";
import { main, runDrill } from "./main.js";
import { parseOptions } from "./options.js";
import { createRng } from "./rng.js";
import { drillStartedLine, parseSshTarget, runSshDrill } from "./ssh-drill.js";
import { TRUTH_FILE } from "./truth.js";

let trap: RunningSshTrap;

beforeAll(async () => {
  trap = await startTestTrap(testEnv(tempDir("nw-drill-trap-")));
});

afterAll(async () => {
  await trap.close();
  cleanTempDirs();
});

function logLines() {
  const dir = trap.config.logDir;
  return readdirSync(dir)
    .flatMap((name) => readFileSync(join(dir, name), "utf8").trim().split("\n"))
    .filter((line) => line !== "")
    .map((line) => sshLogLineSchema.parse(JSON.parse(line)));
}

describe("SSH drill targets", () => {
  it("accepts only loopback or private ip:port", () => {
    expect(parseSshTarget("127.0.0.1:2222")).toEqual({ host: "127.0.0.1", port: 2222 });
    expect(parseSshTarget("192.168.1.10:22")).toEqual({ host: "192.168.1.10", port: 22 });
    expect(parseSshTarget("8.8.8.8:22")).toMatchObject({ error: /loopback or private/ });
    expect(parseSshTarget("2222")).toMatchObject({ error: /ip:port/ });
    expect(parseSshTarget("127.0.0.1:99999")).toMatchObject({ error: /ip:port/ });
  });

  it("records a private target's wave as mixed and a loopback one by address", () => {
    const options = { runId: "run-1", waveId: "w", target: { host: "10.0.0.5", port: 22 } };
    expect(drillStartedLine("ssh-guessing", options, new Date(0))).toMatchObject({
      address: "mixed",
      expected_verdict: "attack",
    });
  });
});

describe("SSH drills against the real decoy", () => {
  it("guesses passwords without ever getting in", async () => {
    const result = await runSshDrill("ssh-guessing", {
      target: { host: "127.0.0.1", port: trap.sshPort },
      intensity: 1,
      rng: createRng(7),
      runId: "run-g",
      waveId: "run-g-0-ssh-guessing",
    });
    expect(result.loggedIn).toBe(false);
    expect(result.attempts).toBe(16);
    expect(result.truth).toMatchObject({ event: "ended", pattern: "ssh-guessing", sent: 16 });
    const attempts = logLines().flatMap((l) => (l.event === "auth_attempt" ? [l.success] : []));
    expect(attempts.length).toBeGreaterThanOrEqual(16);
    expect(attempts).not.toContain(true);
  });

  it("logs in as an intruder, types commands and writes the truth file", async () => {
    const truthDir = tempDir("nw-drill-truth-");
    const parsed = parseOptions(
      [
        "--pattern",
        "ssh-intruder",
        "--ssh-target",
        `127.0.0.1:${String(trap.sshPort)}`,
        "--truth-dir",
        truthDir,
      ],
      {},
    );
    if (parsed.kind !== "run") throw new Error("bad options");
    const out: string[] = [];
    const code = await runDrill(
      parsed.options,
      { out: (l) => out.push(l), err: () => undefined },
      {
        typeDelayMs: 10,
      },
    );
    expect(code).toBe(0);
    expect(out.at(-1)).toContain("logged in");
    const commands = logLines().flatMap((l) => (l.event === "command" ? [l.command] : []));
    expect(commands).toEqual(expect.arrayContaining(["uname -a", "cat /etc/passwd", "exit"]));
    const truth = readFileSync(join(truthDir, TRUTH_FILE), "utf8")
      .trim()
      .split("\n")
      .map((l) => trafficTruthLineSchema.parse(JSON.parse(l)));
    expect(truth.map((t) => t.event)).toEqual(["started", "ended"]);
    expect(truth[0]).toMatchObject({ pattern: "ssh-intruder", address: "127.0.0.1" });
  });

  it("goes through the CLI and refuses public targets there", async () => {
    const err: string[] = [];
    const io = { out: () => undefined, err: (l: string) => err.push(l) };
    expect(
      await main(["--pattern", "ssh-guessing", "--ssh-target", "203.0.113.9:22"], {}, io, []),
    ).toBe(2);
    expect(err.join("\n")).toContain("only go to loopback or private addresses");
    const options = parseOptions(["--pattern", "quiet"], {});
    if (options.kind !== "run") throw new Error("bad options");
    expect(await runDrill(options.options, io)).toBe(2);
  });

  it("reports a failed connection when the decoy is gone", async () => {
    const result = await runSshDrill("ssh-intruder", {
      target: { host: "127.0.0.1", port: 1 },
      intensity: 1,
      rng: createRng(1),
      runId: "run-x",
      waveId: "run-x-0-ssh-intruder",
      timeoutMs: 2000,
    });
    expect(result).toMatchObject({ loggedIn: false, failed: 1 });
  });
});
