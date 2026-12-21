import { join } from "node:path";
import { healthStatus, listeningPort } from "@night-watch/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNightWatchApp, modelFromConfig } from "./app.js";
import { readAgentsConfig } from "./config/env.js";
import { AGENT_TEAM, SERVICE_NAME, followsGoldenRule, newIncidentId } from "./index.js";
import { silentLogger } from "./loop.js";
import { start } from "./main.js";
import { cleanTempDirs, seedIncident, tempDir } from "./testing/support.js";

afterEach(cleanTempDirs);

/** The environment `start` runs with, everything inside `dir` (the run log too). */
const runEnv = (dir: string) => ({
  PORT: "0",
  NW_DB_PATH: join(dir, "nw.db"),
  NW_LOG_DIR: join(dir, "logs"),
  NW_RUNS_DIR: join(dir, "runs"),
});

describe("agent team", () => {
  it("never lets an AI agent take an action", () => {
    expect(followsGoldenRule(AGENT_TEAM)).toBe(true);
    expect(followsGoldenRule([{ name: "Rogue", usesAi: true, takesActions: true }])).toBe(false);
  });

  it("makes incident IDs with Omega's createId", () => {
    const id = newIncidentId();
    expect(id).toMatch(
      /^incident_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(newIncidentId()).not.toBe(id);
  });
});

describe("app wiring", () => {
  it("builds a model only when a key and a call budget exist", () => {
    expect(modelFromConfig(readAgentsConfig({})).provider).toBeUndefined();
    expect(
      modelFromConfig(readAgentsConfig({ ANTHROPIC_API_KEY: "k", NW_MODEL_CALLS_PER_HOUR: "0" }))
        .reason,
    ).toBe("the model call cap is 0");
    const built = modelFromConfig(readAgentsConfig({ ANTHROPIC_API_KEY: "k" }));
    expect(built.provider?.id).toBe("anthropic:claude-haiku-5-5");
    const viaClaude = modelFromConfig(
      readAgentsConfig({ NW_MODEL: "claude-code:claude-sonnet-5-5" }, () => ({
        bin: "/opt/claude",
      })),
    );
    expect(viaClaude.provider?.id).toBe("claude-code:claude-sonnet-5-5");
    expect(viaClaude.provider?.requestModel).toBe("claude-sonnet-5-5");
  });

  it("decides with the rules when no model is configured", async () => {
    const dir = tempDir();
    const config = readAgentsConfig({
      NW_DB_PATH: join(dir, "nw.db"),
      NW_LOG_DIR: join(dir, "logs"),
    });
    const app = createNightWatchApp({ config, provider: null, client: null });
    const id = seedIncident(app.db);
    const result = await app.incidents.run(id);
    expect(result.status).toBe("succeeded");
    expect(app.thresholds.policy.minConfidenceToBlock).toBe(0.7);
    app.close();
  });
});

describe("main", () => {
  it("starts the health endpoint and the loop, and stops cleanly", async () => {
    const dir = tempDir();
    const running = await start(
      {
        PORT: "0",
        NW_DB_PATH: join(dir, "nw.db"),
        NW_LOG_DIR: join(dir, "logs"),
        NW_RUNS_DIR: join(dir, "runs"),
        NW_POLL_MS: "100",
      },
      silentLogger,
    );
    const res = await fetch(`http://127.0.0.1:${String(listeningPort(running.server))}/health`);
    expect(await res.json()).toEqual(healthStatus(SERVICE_NAME));
    await running.stop();
    await running.stop();
    expect(running.server.listening).toBe(false);
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("database is gone")), /: database is gone$/],
    ["returns on its own", () => Promise.resolve(), /^the main loop stopped$/],
  ] as const)("turns unhealthy and exits non-zero when the main loop %s", async (_, run, why) => {
    const dir = tempDir();
    let exited: (code: number) => void = () => undefined;
    const exitCode = new Promise<number>((resolve) => (exited = resolve));
    const running = await start(runEnv(dir), silentLogger, {
      exit: (code) => {
        exited(code);
      },
      createApp: (options) => {
        const app = createNightWatchApp(options);
        vi.spyOn(app.nightWatch, "run").mockImplementation(run);
        return app;
      },
    });
    expect(await exitCode).toBe(1);
    expect(running.problem()).toMatch(why);
    expect(running.server.listening).toBe(false);
  });

  it("stays healthy while the loop runs and after a clean stop", async () => {
    const dir = tempDir();
    const exits: number[] = [];
    const running = await start(runEnv(dir), silentLogger, { exit: (code) => exits.push(code) });
    expect(running.problem()).toBeUndefined();
    await running.stop();
    expect(running.problem()).toBeUndefined();
    expect(exits).toEqual([]);
  });

  it("closes the database when the port is taken", async () => {
    const dir = tempDir();
    const env = { ...runEnv(dir), NW_LOG_DIR: dir };
    const first = await start(env, silentLogger);
    const port = String(listeningPort(first.server));
    await expect(
      start({ ...env, PORT: port, NW_DB_PATH: join(dir, "other.db") }, silentLogger),
    ).rejects.toThrow(/EADDRINUSE/);
    await first.stop();
  });
});
