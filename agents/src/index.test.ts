import { healthStatus, listeningPort } from "@night-watch/shared";
import { describe, expect, it } from "vitest";
import { AGENT_TEAM, SERVICE_NAME, followsGoldenRule } from "./index.js";
import { start } from "./main.js";

describe("agent team", () => {
  it("never lets an AI agent take an action", () => {
    expect(followsGoldenRule(AGENT_TEAM)).toBe(true);
    expect(followsGoldenRule([{ name: "Rogue", usesAi: true, takesActions: true }])).toBe(false);
  });

  it("starts the agents placeholder with a health endpoint", async () => {
    const server = await start({ PORT: "0" });
    const res = await fetch(`http://127.0.0.1:${String(listeningPort(server))}/health`);
    expect(await res.json()).toEqual(healthStatus(SERVICE_NAME));
    server.close();
  });
});
