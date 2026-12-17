import { listeningPort } from "@night-watch/shared";
import { expect, it } from "vitest";
import { DEFAULT_PORT, SERVICE_NAME } from "./index.js";
import { start } from "./main.js";

it("starts the trap placeholder, which knows nothing but its health route", async () => {
  expect(DEFAULT_PORT).toBe(3001);
  const server = await start({ PORT: "0" });
  const base = `http://127.0.0.1:${String(listeningPort(server))}`;
  expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ service: SERVICE_NAME });
  expect((await fetch(`${base}/admin`)).status).toBe(404);
  server.close();
});
