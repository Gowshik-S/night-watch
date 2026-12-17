import { join } from "node:path";
import { healthStatus, listeningPort } from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createNightWatchApp, modelFromConfig } from "./app.js";
import { readAgentsConfig } from "./config/env.js";
import { AGENT_TEAM, SERVICE_NAME, followsGoldenRule, newIncidentId } from "./index.js";
import { silentLogger } from "./loop.js";
import { start } from "./main.js";
import { cleanTempDirs, seedIncident, tempDir } from "./testing/support.js";

afterEach(cleanTempDirs);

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

  it("closes the database when the port is taken", async () => {
    const dir = tempDir();
    const env = { PORT: "0", NW_DB_PATH: join(dir, "nw.db"), NW_LOG_DIR: dir };
    const first = await start(env, silentLogger);
    const port = String(listeningPort(first.server));
    await expect(
      start({ ...env, PORT: port, NW_DB_PATH: join(dir, "other.db") }, silentLogger),
    ).rejects.toThrow(/EADDRINUSE/);
    await first.stop();
  });
});
