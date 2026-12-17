import { healthStatus, listeningPort } from "@night-watch/shared";
import { describe, expect, it } from "vitest";
import { AGENT_TEAM, SERVICE_NAME, followsGoldenRule, newIncidentId } from "./index.js";
import { start } from "./main.js";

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

  it("starts the agents placeholder with a health endpoint", async () => {
    const server = await start({ PORT: "0" });
    const res = await fetch(`http://127.0.0.1:${String(listeningPort(server))}/health`);
    expect(await res.json()).toEqual(healthStatus(SERVICE_NAME));
    server.close();
  });
});
