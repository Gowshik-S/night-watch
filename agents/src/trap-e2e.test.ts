import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TRAP_LOG_FILE, decoyKeyId, findDecoyKeys, trapLogLineSchema } from "@night-watch/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The test reaches into the demo shop's, trap's and traffic generator's sources so everything runs
// in one process; the agents package itself never depends on them.
import { readConfig, startShop, type RunningShop } from "../../demo-shop/src/index.js";
import { createPinnedFetch, runTraffic } from "../../traffic/src/index.js";
import { start as startTrap, type RunningTrap } from "../../trap/src/index.js";
import { createNightWatchApp, type NightWatchApp } from "./app.js";
import { readAgentsConfig } from "./config/env.js";
import { listDecisions } from "./db/decisions.js";
import { activeDecoyKey, listDecoyKeys } from "./db/decoy-keys.js";
import { listIncidents } from "./db/incidents.js";
import { listTrapRequests } from "./sentinel/trap-reader.js";
import { cleanTempDirs, tempDir, testThresholds } from "./testing/support.js";

const TOKEN = "e2e-trap-internal-token-0123456789-abcdefghij";

let truthDir: string;
let trapDir: string;
let trap: RunningTrap;
let shop: RunningShop;
let app: NightWatchApp;
/** Every request the test makes goes through this client, closed before the shop is. */
const client = createPinnedFetch({ address: "127.0.0.1", family: 4 }, 20);

beforeAll(async () => {
  const logDir = tempDir("nw-trap-e2e-logs-");
  truthDir = tempDir("nw-trap-e2e-truth-");
  trapDir = tempDir("nw-trap-e2e-trap-");
  trap = await startTrap(
    { PORT: "0", NW_TRAP_LOG_DIR: trapDir, NW_TRAP_DELAY_MS: "5", NW_TRAP_JITTER_MS: "5" },
    { onSignals: false },
  );
  shop = await startShop(
    readConfig({
      PORT: "0",
      HOST: "127.0.0.1",
      NW_LOG_DIR: logDir,
      NW_INTERNAL_PORT: "0",
      NW_INTERNAL_TOKEN: TOKEN,
      NW_TRAP_URL: trap.url,
    }),
    { workCost: { msPerKib: 0.01, maxMs: 20 } },
  );
  const config = readAgentsConfig({
    NW_DB_PATH: `${tempDir("nw-trap-e2e-db-")}/night-watch.db`,
    NW_LOG_DIR: logDir,
    NW_TRAP_LOG_DIR: trapDir,
    DEMO_SHOP_INTERNAL_URL: shop.internalUrl,
    NW_INTERNAL_TOKEN: TOKEN,
  });
  // Rule-based decisions (no model); traps last 2 s so the test can watch them expire.
  app = createNightWatchApp({
    config,
    thresholds: testThresholds({ policy: { minDurationSeconds: 1, maxDurationSeconds: 2 } }),
    provider: null,
  });
  await app.nightWatch.start();
});

afterAll(async () => {
  app.close();
  client.close();
  await shop.close();
  await trap.close();
  cleanTempDirs();
});

function traffic(pattern: "student-rush" | "scanner", intensity: number, seed: number) {
  return runTraffic(
    {
      target: new URL(shop.publicUrl),
      pattern,
      sshDrill: undefined,
      sshTarget: { host: "127.0.0.1", port: 2222 },
      schedule: false,
      intensity,
      durationMs: 3_000,
      seed,
      maxRps: 100,
      maxRequests: 1_000,
      strict: false,
      concurrency: 20,
      truthDir,
      allowRemote: false,
    },
    { fetch: client.fetch },
  );
}

async function round(): Promise<void> {
  await app.nightWatch.maintain();
  app.nightWatch.tick();
  await app.nightWatch.idle();
}

const get = (path: string, visitor: string, headers: Record<string, string> = {}) =>
  client.fetch(new URL(path, shop.publicUrl), {
    headers: { "x-visitor-id": visitor, ...headers },
  });

function trapLines(visitor: string) {
  return readFileSync(join(trapDir, TRAP_LOG_FILE), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => trapLogLineSchema.parse(JSON.parse(line)))
    .filter((line) => line.visitor_id === visitor);
}

describe("the trap, end to end", () => {
  it("traps the scanner, sends its later requests to the trap, never traps the rush", async () => {
    const [rush] = await traffic("student-rush", 2, 51);
    const [scan] = await traffic("scanner", 1, 52);
    const scanner = scan?.truth.visitor_ids[0] ?? "";
    const rushVisitors = new Set(rush?.truth.visitor_ids);
    await round();

    expect(shop.limits.get(scanner)?.kind).toBe("trap");
    expect(shop.limits.list().filter((l) => rushVisitors.has(l.visitor_id))).toEqual([]);
    const incidents = listIncidents(app.db);
    const scanIncident = incidents.find((i) => i.subject === scanner);
    expect(listDecisions(app.db, scanIncident?.id)[0]).toMatchObject({
      finalAction: "trap",
      policyRules: expect.arrayContaining(["decoy_allows_trap"]) as unknown,
    });
    for (const incident of incidents.filter(
      (i) => i.subject === rush?.truth.address || rushVisitors.has(i.subject),
    ))
      for (const decision of listDecisions(app.db, incident.id))
        expect(decision.finalAction).not.toBe("trap");

    // Later requests from the scanner reach the trap app, not the shop.
    const trapped = await get("/admin/users", scanner);
    expect(trapped.status).toBe(200);
    expect(await trapped.text()).toContain("example.invalid");
    const shopsWhileTrapped = await get("/shops", scanner);
    expect(await shopsWhileTrapped.text()).not.toContain("shop-lantern");
    expect(trapLines(scanner).map((l) => l.path)).toEqual(["/admin/users", "/shops"]);
    // A student is untouched.
    const student = [...rushVisitors][0] ?? "";
    expect(await (await get("/shops", student)).text()).toContain("shop-lantern");
    expect(trapLines(student)).toEqual([]);

    // Sentinel copies trap.jsonl, so the report can say what the attacker tried.
    await round();
    expect(listTrapRequests(app.db, scanner).map((r) => r.path)).toEqual([
      "/admin/users",
      "/shops",
    ]);

    // The trap expires on its own and the scanner reaches the real shop again.
    await delay(2_200);
    expect(shop.limits.get(scanner)).toBeUndefined();
    expect(await (await get("/shops", scanner)).text()).toContain("shop-lantern");
    expect(trapLines(scanner)).toHaveLength(2);
  }, 30_000);

  it("replaces a used decoy key once: the old one is retired, the shop serves the new one", async () => {
    const thief = "v-key-thief";
    const stolen = findDecoyKeys(await (await get("/.env", thief)).text())[0] ?? "";
    expect(stolen).not.toBe("");
    await get("/shops", thief, { authorization: `Bearer ${stolen}` });
    await round();

    const incident = listIncidents(app.db).find((i) => i.subject === thief);
    expect(incident?.signals.decoy_key_uses).toBe(1);
    const decision = listDecisions(app.db, incident?.id)[0];
    expect(decision?.policyRules).toContain("decoy_key_rotates");
    const active = activeDecoyKey(app.db);
    expect(active).toMatchObject({ pushStatus: "done", incidentId: incident?.id });
    expect(active?.key).not.toBe(stolen);
    expect(shop.decoyKeys.key).toBe(active?.key);
    expect(findDecoyKeys(await (await get("/config.json", "v-other")).text())).toEqual([
      active?.key,
    ]);
    // The shop still recognises the retired key in any request.
    expect(shop.decoyKeys.match([stolen])).toBe(decoyKeyId(stolen));

    // Running the decision again (a re-run after a crash) rotates nothing.
    await app.responder.respond(decision?.id ?? 0);
    await round();
    expect(listDecoyKeys(app.db)).toHaveLength(1);
    expect(shop.decoyKeys.key).toBe(active?.key);

    // The thief reads the new key and uses it in the same incident: it is replaced as well.
    // (Read from another visitor: the thief itself may already be limited.)
    const second = active?.key ?? "";
    await get("/shops", thief, { "x-api-key": second });
    await round();
    await app.responder.respond(decision?.id ?? 0);
    const keys = listDecoyKeys(app.db);
    expect(keys.map((k) => [k.incidentId, k.status])).toEqual([
      [incident?.id, "retired"],
      [incident?.id, "active"],
    ]);
    expect(shop.decoyKeys.key).toBe(keys[1]?.key);
  }, 30_000);
});
