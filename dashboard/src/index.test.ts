import { describe, expect, it } from "vitest";
import { SERVICE_NAME, nextStage } from "./index.js";
import { defaultWebDir, start } from "./main.js";

describe("dashboard", () => {
  it("walks the pipeline in order and stops after the Reporter", () => {
    expect(nextStage("Sentinel")).toBe("Analyst");
    expect(nextStage("Judge")).toBe("PR");
    expect(nextStage("Reporter")).toBeUndefined();
  });

  it("finds no built screen next to the sources", () => {
    expect(defaultWebDir("file:///nowhere/src/main.ts")).toBeNull();
  });

  it("starts on 127.0.0.1 with a health endpoint, even before the database exists", async () => {
    const running = await start({
      PORT: "0",
      NW_DB_PATH: "/nonexistent/night-watch.db",
      NW_DASHBOARD_WEB_DIR: "",
      LOG_LEVEL: "silent",
    });
    try {
      expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const body: unknown = await (await fetch(`${running.url}/health`)).json();
      expect(body).toMatchObject({ service: SERVICE_NAME, status: "ok", database: "waiting" });
    } finally {
      await running.stop();
      await running.stop();
    }
  });
});
