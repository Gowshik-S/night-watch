import { listeningPort } from "@night-watch/shared";
import { describe, expect, it } from "vitest";
import { SERVICE_NAME, nextStage } from "./index.js";
import { start } from "./main.js";

describe("dashboard", () => {
  it("walks the pipeline in order and stops after the Reporter", () => {
    expect(nextStage("Sentinel")).toBe("Analyst");
    expect(nextStage("Judge")).toBe("Reporter");
    expect(nextStage("Reporter")).toBeUndefined();
  });

  it("starts the dashboard placeholder with a health endpoint", async () => {
    const server = await start({ PORT: "0" });
    const body: unknown = await (
      await fetch(`http://127.0.0.1:${String(listeningPort(server))}/health`)
    ).json();
    expect(body).toMatchObject({ service: SERVICE_NAME, status: "ok" });
    server.close();
  });
});
