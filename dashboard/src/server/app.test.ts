import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTempDb, type TempDb } from "../testing/db.js";
import { T0, morningSummary } from "../testing/fixtures.js";
import type { WireEvent } from "../state/types.js";
import { buildDashboardApp, corsHeaders, type AppConfig, type DashboardApp } from "./app.js";
import { EventReader, openReadOnly } from "./reader.js";

const CONFIG: AppConfig = {
  webDir: null,
  devOrigin: null,
  pollMs: 20,
  heartbeatMs: 60_000,
  maxClients: 5,
  runsDir: null,
};

let temp: TempDb;
let reader: EventReader;
let server: DashboardApp;

function build(config: Partial<AppConfig> = {}, path = temp.path): DashboardApp {
  reader = new EventReader(path, undefined, 0);
  server = buildDashboardApp(reader, { ...CONFIG, ...config });
  return server;
}

beforeEach(() => {
  temp = createTempDb();
});

afterEach(async () => {
  await server.app.close();
  reader.close();
  temp.dispose();
});

/** Reads SSE frames from a live stream until `count` events have arrived. */
async function readFrames(
  response: Response,
  count: number,
  onEvent?: (event: WireEvent, index: number) => void,
): Promise<{ events: WireEvent[]; raw: string }> {
  const body = response.body;
  if (body === null) throw new Error("no body");
  const textReader = body.pipeThrough(new TextDecoderStream()).getReader();
  const events: WireEvent[] = [];
  let raw = "";
  while (events.length < count) {
    const { value, done } = await textReader.read();
    if (done) break;
    raw += value;
    const frames = raw.split("\n\n");
    const complete = frames.slice(0, -1).flatMap((frame) => {
      const data = frame.split("\n").find((line) => line.startsWith("data: "));
      return data === undefined ? [] : [JSON.parse(data.slice(6)) as WireEvent];
    });
    for (const event of complete.slice(events.length)) {
      events.push(event);
      onEvent?.(event, events.length - 1);
    }
  }
  await textReader.cancel();
  return { events, raw };
}

describe("read-only API", () => {
  it("has no write routes", async () => {
    const { app, routes } = build({ webDir: tmpdir() });
    await app.ready();
    expect(routes.length).toBeGreaterThan(5);
    for (const route of routes) expect(["GET", "HEAD"]).toContain(route.method);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const response = await app.inject({ method, url: "/api/events" });
      expect(response.statusCode).toBe(404);
    }
  });

  it("opens the database read-only", () => {
    temp.insertEvent("model_call", {}, T0);
    const db = openReadOnly(temp.path);
    try {
      expect(() => {
        db.exec(
          "INSERT INTO events (type, data, created_at_ms, created_at) VALUES ('x', '{}', 1, 'x')",
        );
      }).toThrow(/readonly|read-only|query_only/i);
    } finally {
      db.close();
    }
  });

  it("pages events in ID order", async () => {
    for (let i = 1; i <= 5; i += 1) temp.insertEvent("model_call", { units: i }, T0 + i);
    const { app } = build();
    const first = (await app.inject("/api/events?after=0&limit=2")).json<{
      events: WireEvent[];
      last_id: number;
      has_more: boolean;
    }>();
    expect(first.events.map((e) => e.id)).toEqual([1, 2]);
    expect(first).toMatchObject({ last_id: 2, has_more: true });
    const rest = (await app.inject(`/api/events?after=${String(first.last_id)}`)).json<{
      events: WireEvent[];
      has_more: boolean;
    }>();
    expect(rest.events.map((e) => e.id)).toEqual([3, 4, 5]);
    expect(rest.has_more).toBe(false);
    expect((await app.inject("/api/events?after=-1")).statusCode).toBe(400);
    expect((await app.inject("/api/events?limit=99999")).statusCode).toBe(400);
  });

  it("adds decision and incident details, masked", async () => {
    temp.db.exec(
      `INSERT INTO incidents VALUES (1, 'address', '203.0.113.101', '203.0.113.101', 1000, 4000,
        '{"window_seconds":10,"top_path":"/from/203.0.113.101"}')`,
    );
    temp.db.exec(
      "INSERT INTO decisions VALUES (1, 1, 0.9, 'flood', 'lots from 203.0.113.101', 'trap', 600, 'r', '')",
    );
    temp.insertEvent(
      "incident_opened",
      { triggers: ["high_rate"], subject_kind: "address" },
      T0,
      1,
    );
    temp.insertEvent(
      "decision_recorded",
      { decision_id: 1, verdict: "attack", final_action: "slow_down" },
      T0,
      1,
    );
    temp.insertEvent("decision_recorded", { decision_id: 99, verdict: "attack" }, T0, 1);
    temp.insertEvent(
      "action_starting",
      { target: "198.51.100.7", api_key: "sk" },
      T0,
      1,
      "slow_down:198.51.100.7",
    );
    temp.db.exec(
      "INSERT INTO events (type, data, created_at_ms, created_at) VALUES ('odd', '[1,2]', 1, 'x')",
    );
    const { app } = build();
    const { events } = (await app.inject("/api/events")).json<{ events: WireEvent[] }>();
    expect(events[0]?.data).toEqual({
      triggers: ["high_rate"],
      subject_kind: "address",
      subject: "203.0.113.x",
      address: "203.0.113.x",
      first_seen_ms: 1000,
      last_seen_ms: 4000,
      window_seconds: 10,
    });
    expect(events[1]?.data).toMatchObject({
      verdict: "attack",
      confidence: 0.9,
      attack_type: "flood",
      evidence: "lots from 203.0.113.x",
      proposed_action: "trap",
      final_duration_seconds: 600,
    });
    expect(events[2]?.data).toEqual({ decision_id: 99, verdict: "attack" });
    expect(events[3]).toMatchObject({
      actionId: "slow_down:198.51.100.x",
      data: { target: "198.51.100.x", api_key: "[hidden]" },
    });
    expect(events[4]?.data).toEqual({});
  });

  it("serves traffic rows by address", async () => {
    temp.db.exec(
      "INSERT INTO traffic_windows VALUES (1, 1000, 1000, 'address', 'a', 5, 0), (2, 1000, 1000, 'visitor', 'v', 5, 0), (3, 2000, 1000, 'address', 'a', 7, 4)",
    );
    const { app } = build();
    const body = (await app.inject("/api/traffic?after=1")).json<{
      rows: unknown[];
      last_id: number;
    }>();
    expect(body).toEqual({
      rows: [{ id: 3, windowStartMs: 2000, windowMs: 1000, requests: 7, limited: 4 }],
      last_id: 3,
      has_more: false,
    });
  });

  it("summarizes a night", async () => {
    const night = Date.UTC(2026, 11, 17, 23);
    temp.insertEvent("incident_opened", { triggers: [] }, night, null);
    temp.insertEvent("decision_recorded", { verdict: "attack" }, night + 1000, null);
    temp.insertEvent("model_call", {}, Date.UTC(2026, 11, 19, 1), null);
    const { app } = build();
    const one = (await app.inject("/api/summary/2026-12-17")).json<{
      summary: { counters: { events: number } };
    }>();
    expect(one.summary.counters.events).toBe(2);
    const latest = (await app.inject("/api/summary/latest")).json<{
      window: { nightId: string };
    }>();
    expect(latest.window.nightId).toBe("2026-12-18");
    const all = (await app.inject("/api/summary/all")).json<{
      summary: { counters: { events: number } };
    }>();
    expect(all.summary.counters.events).toBe(3);
    expect((await app.inject("/api/summary/2026-02-30")).statusCode).toBe(400);
    expect((await app.inject("/api/summary/yesterday")).statusCode).toBe(400);
    expect(one).toMatchObject({ morning: null });
  });

  it("works nights out with the agents' time zone and cutoff", async () => {
    // 17:00 and 18:30 IST on the same evening: one night in Asia/Kolkata, two with a UTC cutoff.
    temp.insertEvent("incident_opened", { triggers: [] }, Date.UTC(2026, 11, 17, 11, 30), null);
    temp.insertEvent("incident_opened", { triggers: [] }, Date.UTC(2026, 11, 17, 13), null);
    const { app } = build({ night: { timeZone: "Asia/Kolkata", cutoff: "12:00" } });
    const night = (await app.inject("/api/summary/2026-12-17")).json<{
      window: { fromMs: number; toMs: number };
      summary: { counters: { events: number } };
    }>();
    expect(night.summary.counters.events).toBe(2);
    expect(night.window.fromMs).toBe(Date.UTC(2026, 11, 17, 6, 30));
    const latest = (await app.inject("/api/summary/latest")).json<{
      window: { nightId: string };
    }>();
    expect(latest.window.nightId).toBe("2026-12-17");
  });

  it("adds the Reporter's summary.json for the night, masked, once it is written", async () => {
    const runsDir = mkdtempSync(join(tmpdir(), "nw-runs-"));
    try {
      mkdirSync(join(runsDir, "2026-12-17"));
      const written = { ...morningSummary(), needs_you: [] };
      const crash = { time: "02:30", text: "seen from 198.51.100.23" };
      writeFileSync(
        join(runsDir, "2026-12-17", "summary.json"),
        JSON.stringify({ ...written, crash_resume: [crash] }),
      );
      temp.insertEvent("model_call", {}, Date.UTC(2026, 11, 17, 23), null);
      const { app } = build({ runsDir });
      const body = (await app.inject("/api/summary/2026-12-17")).json<{
        morning: { headline_facts: { attacks_stopped: number }; crash_resume: unknown[] };
      }>();
      expect(body.morning.headline_facts.attacks_stopped).toBe(3);
      expect(body.morning.crash_resume).toEqual([
        { time: "02:30", text: "seen from 198.51.100.x" },
      ]);
      expect(body.morning).not.toHaveProperty("timeline");
      const other = (await app.inject("/api/summary/2026-12-18")).json<{ morning: unknown }>();
      expect(other.morning).toBeNull();
    } finally {
      rmSync(runsDir, { recursive: true, force: true });
    }
  });

  it("serves the agents' night-shift log for a night, masked, read only", async () => {
    const runsDir = mkdtempSync(join(tmpdir(), "nw-runs-"));
    try {
      mkdirSync(join(runsDir, "2026-12-17"));
      writeFileSync(
        join(runsDir, "2026-12-17", "night-shift.log"),
        "02:14  sentinel     flood from 1 visitor, 41 req/s\n02:15  responder    slowed 198.51.100.23\u0007\n",
      );
      temp.insertEvent("model_call", {}, Date.UTC(2026, 11, 17, 23), null);
      const { app } = build({ runsDir });
      const latest = (await app.inject("/api/night-shift/latest")).json<{
        night_id: string;
        log: { lines: string[]; truncated: boolean };
      }>();
      expect(latest).toEqual({
        night_id: "2026-12-17",
        log: {
          lines: [
            "02:14  sentinel     flood from 1 visitor, 41 req/s",
            "02:15  responder    slowed 198.51.100.x",
          ],
          truncated: false,
        },
      });
      const none = (await app.inject("/api/night-shift/2026-12-18")).json<{ log: unknown }>();
      expect(none.log).toBeNull();
      expect((await app.inject("/api/night-shift/all")).statusCode).toBe(400);
      expect((await app.inject("/api/night-shift/..%2Fetc")).statusCode).toBe(400);
    } finally {
      rmSync(runsDir, { recursive: true, force: true });
    }
  });

  it("waits for a database that does not exist yet", async () => {
    const { app } = build({}, join(tmpdir(), "nw-missing", "none.db"));
    expect((await app.inject("/api/events")).statusCode).toBe(503);
    expect((await app.inject("/api/health")).json()).toEqual({
      service: "dashboard",
      status: "ok",
      database: "waiting",
      latest_event_id: null,
    });
    const latest = (await app.inject("/api/summary/latest")).json<{
      window: { nightId: string };
    }>();
    expect(latest.window.nightId).toBe("all");
  });

  it("reports health and sends security headers", async () => {
    temp.insertEvent("model_call", {}, T0);
    const { app } = build();
    const response = await app.inject("/health");
    expect(response.json()).toEqual({
      service: "dashboard",
      status: "ok",
      database: "ready",
      latest_event_id: 1,
    });
    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("allows CORS for the dev origin only", async () => {
    const { app } = build({ devOrigin: "http://127.0.0.1:5173" });
    const dev = await app.inject({
      url: "/api/health",
      headers: { origin: "http://127.0.0.1:5173" },
    });
    expect(dev.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:5173");
    const other = await app.inject({
      url: "/api/health",
      headers: { origin: "https://evil.example" },
    });
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
    expect(corsHeaders("http://x", null)).toEqual({});
  });
});

describe("SSE stream", () => {
  it("replays from Last-Event-ID, then streams new rows", async () => {
    for (let i = 1; i <= 3; i += 1) temp.insertEvent("model_call", { units: i }, T0 + i);
    const { app } = build({ heartbeatMs: 30 });
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const response = await fetch(`${base}/api/stream?after=0`, {
      headers: { "last-event-id": "1" },
      signal: controller.signal,
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    // A new row is written while the stream is open, after the replay has been sent.
    const { events, raw } = await readFrames(response, 3, (_event, index) => {
      if (index === 1) temp.insertEvent("incident_opened", { triggers: [] }, T0 + 9, null);
    });
    controller.abort();
    expect(events.map((e) => [e.id, e.type])).toEqual([
      [2, "model_call"],
      [3, "model_call"],
      [4, "incident_opened"],
    ]);
    expect(raw).toContain("id: 2\n");
    expect(raw).toContain("retry: 3000");
  });

  it("starts from ?after= without a Last-Event-ID, and sends heartbeats", async () => {
    temp.insertEvent("model_call", {}, T0);
    temp.insertEvent("model_call", {}, T0);
    const { app } = build({ heartbeatMs: 20 });
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const response = await fetch(`${base}/api/stream?after=1`, { signal: controller.signal });
    const { events } = await readFrames(response, 1);
    expect(events.map((e) => e.id)).toEqual([2]);
    const again = await fetch(`${base}/api/stream?after=2`, { signal: controller.signal });
    const textReader = again.body?.pipeThrough(new TextDecoderStream()).getReader();
    let raw = "";
    while (textReader !== undefined && !raw.includes(": heartbeat")) {
      const { value, done } = await textReader.read();
      if (done) break;
      raw += value;
    }
    controller.abort();
    expect(raw).toContain(": heartbeat");
  });

  it("refuses streams over the client limit", async () => {
    const { app } = build({ maxClients: 1 });
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const first = await fetch(`${base}/api/stream`, { signal: controller.signal });
    expect(first.status).toBe(200);
    const second = await fetch(`${base}/api/stream`);
    expect(second.status).toBe(503);
    controller.abort();
  });
});

describe("static screen", () => {
  let web: string;

  beforeEach(() => {
    web = mkdtempSync(join(tmpdir(), "nw-web-"));
    mkdirSync(join(web, "assets"));
    writeFileSync(join(web, "index.html"), "<!doctype html><title>NW</title>");
    writeFileSync(join(web, "assets", "app.js"), "console.log(1)");
  });

  afterEach(() => {
    rmSync(web, { recursive: true, force: true });
  });

  it("serves the screen and its assets, nothing else", async () => {
    const { app } = build({ webDir: web });
    const index = await app.inject("/");
    expect(index.headers["content-type"]).toContain("text/html");
    expect(index.body).toContain("<title>NW</title>");
    expect((await app.inject("/summary")).body).toContain("NW");
    const asset = await app.inject("/assets/app.js");
    expect(asset.headers["cache-control"]).toContain("immutable");
    expect((await app.inject("/assets/missing.js")).statusCode).toBe(404);
    expect((await app.inject("/%2e%2e/%2e%2e/etc/passwd.js")).statusCode).toBe(404);
    expect((await app.inject("/api/nope")).statusCode).toBe(404);
  });
});
