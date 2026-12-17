import { healthStatus, listeningPort } from "@night-watch/shared";
import { expect, it } from "vitest";
import { DEFAULT_PORT, SERVICE_NAME } from "./index.js";
import { start } from "./main.js";

it("starts the demo shop placeholder with a health endpoint", async () => {
  expect(DEFAULT_PORT).toBe(3000);
  const server = await start({ PORT: "0" });
  const res = await fetch(`http://127.0.0.1:${String(listeningPort(server))}/health`);
  expect(await res.json()).toEqual(healthStatus(SERVICE_NAME));
  server.close();
});
