import type { Analysis, Proposal } from "@night-watch/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The test reaches into the demo shop's and traffic generator's sources so everything runs in one
// process; the agents package itself never depends on them.
import { readConfig, startShop, type RunningShop } from "../../demo-shop/src/index.js";
import { createPinnedFetch, runTraffic } from "../../traffic/src/index.js";
import { createNightWatchApp, type NightWatchApp } from "./app.js";
import { readAgentsConfig } from "./config/env.js";
import { listActions } from "./db/actions.js";
import { listDecisions } from "./db/decisions.js";
import { listEvents } from "./db/events.js";
import { listIncidents } from "./db/incidents.js";
import {
  cleanTempDirs,
  inputSignals,
  scriptedAgents,
  tempDir,
  testThresholds,
} from "./testing/support.js";

const TOKEN = "e2e-internal-token-0123456789-abcdefghij";

let logDir: string;
let truthDir: string;
let shop: RunningShop;
let app: NightWatchApp;
/** The traffic's HTTP client; its kept-alive connections are closed before the shop. */
let client: ReturnType<typeof createPinnedFetch>;
/** One clock for the agents and the shop's limits, so expiry needs no waiting. */
let clock = Date.now();
const now = (): number => clock;

/**
 * A scripted model playing both agents from the numbers it is shown, like a sensible model would.
 * The Commander is deliberately aggressive (it always asks to slow down), so the plain-code policy
 * has to protect the rush.
 */
const model = scriptedAgents({
  analyse: (input): Analysis => {
    const s = inputSignals(input);
    if (s !== undefined && s.visitors >= 2 && s.browse_share >= 0.6)
      return {
        verdict: "real_rush",
        confidence: 0.85,
        attack_type: null,
        evidence: `${String(s.visitors)} visitors browsing normally.`,
      };
    // Bot floods may send a browser user agent, so judge by shape: one visitor, one path.
    if (s?.visitors === 1 && s.top_path_share >= 0.8)
      return {
        verdict: "attack",
        confidence: 0.92,
        attack_type: "flood",
        evidence: `${String(s.rps)} requests/s on one path from one visitor.`,
      };
    return {
      verdict: "unclear",
      confidence: 0.5,
      attack_type: null,
      evidence: "The numbers are mixed.",
    };
  },
  propose: (): Proposal => ({
    action: "slow_down",
    duration_seconds: 2,
    reason: "Slow the source down briefly.",
  }),
});

beforeAll(async () => {
  logDir = tempDir("nw-e2e-logs-");
  truthDir = tempDir("nw-e2e-truth-");
  shop = await startShop(
    readConfig({
      PORT: "0",
      HOST: "127.0.0.1",
      NW_LOG_DIR: logDir,
      NW_INTERNAL_PORT: "0",
      NW_INTERNAL_TOKEN: TOKEN,
    }),
    { workCost: { msPerKib: 0.01, maxMs: 20 }, now },
  );
  const config = readAgentsConfig({
    NW_DB_PATH: `${tempDir("nw-e2e-db-")}/night-watch.db`,
    NW_LOG_DIR: logDir,
    DEMO_SHOP_INTERNAL_URL: shop.internalUrl,
    NW_INTERNAL_TOKEN: TOKEN,
  });
  app = createNightWatchApp({ config, thresholds: testThresholds(), provider: model, now });
  client = createPinnedFetch({ address: "127.0.0.1", family: 4 }, 20);
});

afterAll(async () => {
  app.close();
  client.close();
  await shop.close();
  cleanTempDirs();
});

function traffic(
  pattern: "student-rush" | "bot-flood",
  intensity: number,
  durationMs: number,
  seed: number,
) {
  return runTraffic(
    {
      target: new URL(shop.publicUrl),
      pattern,
      sshDrill: undefined,
      sshTarget: { host: "127.0.0.1", port: 2222 },
      schedule: false,
      intensity,
      durationMs,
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

describe("Night Watch end to end", () => {
  it("slows the bot flood, lets the student rush through, and every limit expires", async () => {
    const [rush] = await traffic("student-rush", 2, 4_000, 41);
    const [flood] = await traffic("bot-flood", 1, 2_000, 42);
    const floodVisitor = flood?.truth.visitor_ids[0] ?? "";
    const rushVisitors = new Set(rush?.truth.visitor_ids);

    await app.nightWatch.start();
    app.nightWatch.tick();
    await app.nightWatch.idle();

    const incidents = listIncidents(app.db);
    const floodIncident = incidents.find((i) => i.subject === floodVisitor);
    const rushIncident = incidents.find((i) => i.subject === rush?.truth.address);
    expect(floodIncident?.status).toBe("acted");
    expect(rushIncident?.status).toBe("watching");

    // The flood is slowed in the shop itself.
    const limits = shop.limits.list();
    expect(limits).toHaveLength(1);
    expect(limits[0]).toMatchObject({ visitor_id: floodVisitor, kind: "slow_down" });

    // The rush: no trap, no limit on any student; the policy overrode the Commander.
    expect(limits.some((l) => rushVisitors.has(l.visitor_id))).toBe(false);
    const rushDecision = listDecisions(app.db, rushIncident?.id)[0];
    expect(rushDecision).toMatchObject({
      finalAction: "watch",
      policyRules: ["real_rush_never_blocks"],
    });

    // Every decision carries its evidence in plain words.
    for (const decision of listDecisions(app.db)) {
      expect(decision.analysis.evidence.length).toBeGreaterThan(0);
      expect(decision.reason.length).toBeGreaterThan(0);
      if (decision.analysis.verdict === "unclear")
        expect(["watch", "escalate"]).toContain(decision.finalAction);
    }

    // The limit disappears on its own, and the Responder records that it expired.
    clock += 1_999;
    expect(shop.limits.list()).toHaveLength(1);
    expect(app.responder.recordExpired()).toEqual([]);
    clock += 1;
    expect(shop.limits.list()).toEqual([]);
    expect(app.responder.recordExpired()).toHaveLength(1);
    expect(listActions(app.db).map((a) => [a.kind, a.status])).toEqual([
      ["watch", "recorded"],
      ["slow_down", "expired"],
    ]);
    expect(listEvents(app.db, { type: "action_expired" })).toHaveLength(1);
    expect(listIncidents(app.db).find((i) => i.id === floodIncident?.id)?.status).toBe("closed");
  }, 30_000);
});
