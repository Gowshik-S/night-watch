import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { ev, morningSummary } from "../testing/fixtures.js";
import type { WireEvent } from "../state/types.js";
import { readDashboardConfig } from "./config.js";
import { enrich, fillMissing, incidentDetails, parseData, toWireEvent } from "./enrich.js";
import { MAX_SUMMARY_BYTES, SUMMARY_FILE, readMorningSummary } from "./morning.js";
import {
  MAX_SHIFT_BYTES,
  MAX_SHIFT_LINES,
  NIGHT_SHIFT_FILE,
  readNightShift,
  shiftLines,
} from "./night-shift.js";
import { EventReader, toEventRow, toTrafficRow } from "./reader.js";
import { frame, startCursor, streamEvents } from "./sse.js";
import { resolveStatic } from "./static.js";

describe("night-shift log reader", () => {
  it("drops a partial first line after a cut read and keeps the newest lines", () => {
    expect(shiftLines("ial line\n02:14  a  b\n", true)).toEqual({
      lines: ["02:14  a  b"],
      truncated: true,
    });
    const many = Array.from({ length: MAX_SHIFT_LINES + 5 }, (_, i) => `l${String(i)}`).join("\n");
    const log = shiftLines(many, false);
    expect(log.lines).toHaveLength(MAX_SHIFT_LINES);
    expect(log.lines.at(-1)).toBe(`l${String(MAX_SHIFT_LINES + 4)}`);
    expect(log.truncated).toBe(true);
  });

  it("reads only a night's own file, and only its tail", () => {
    const runsDir = mkdtempSync(join(tmpdir(), "nw-shift-"));
    try {
      mkdirSync(join(runsDir, "2026-12-17"));
      const line = "02:14  sentinel     flood from 1 visitor, 41 req/s\n";
      const big = line.repeat(Math.ceil(MAX_SHIFT_BYTES / line.length) + 10);
      writeFileSync(join(runsDir, "2026-12-17", NIGHT_SHIFT_FILE), big);
      const log = readNightShift(runsDir, "2026-12-17");
      expect(log?.truncated).toBe(true);
      expect(log?.lines.every((l) => l === line.trim())).toBe(true);
      expect(readNightShift(runsDir, "2026-12-18")).toBeNull();
      expect(readNightShift(runsDir, "../x")).toBeNull();
      expect(readNightShift(null, "2026-12-17")).toBeNull();
    } finally {
      rmSync(runsDir, { recursive: true, force: true });
    }
  });
});

describe("config", () => {
  it("defaults to loopback and the shared data path", () => {
    expect(readDashboardConfig({}, "/web")).toEqual({
      host: "127.0.0.1",
      port: 3003,
      dbPath: "data/night-watch.db",
      runsDir: "runs",
      night: { timeZone: "UTC", cutoff: "12:00" },
      webDir: "/web",
      devOrigin: null,
      pollMs: 500,
      heartbeatMs: 15_000,
      maxClients: 20,
    });
  });

  it("reads the agents' night time zone and cutoff", () => {
    expect(
      readDashboardConfig({ NW_TIMEZONE: "Asia/Kolkata", NW_NIGHT_CUTOFF: "18:00" }).night,
    ).toEqual({ timeZone: "Asia/Kolkata", cutoff: "18:00" });
    expect(() => readDashboardConfig({ NW_TIMEZONE: "Atlantis/Capital" })).toThrow(/NW_TIMEZONE/);
  });

  it("reads overrides", () => {
    const config = readDashboardConfig({
      NW_DASHBOARD_HOST: "0.0.0.0",
      PORT: "4000",
      NW_DB_PATH: "/data/nw.db",
      NW_DASHBOARD_WEB_DIR: "/srv",
      NW_DASHBOARD_DEV_ORIGIN: "http://localhost:5173",
      NW_DASHBOARD_POLL_MS: "250",
      NW_DASHBOARD_HEARTBEAT_MS: " ",
      NW_DASHBOARD_MAX_CLIENTS: "3",
    });
    expect(config).toMatchObject({
      host: "0.0.0.0",
      port: 4000,
      dbPath: "/data/nw.db",
      webDir: "/srv",
      devOrigin: "http://localhost:5173",
      pollMs: 250,
      heartbeatMs: 15_000,
      maxClients: 3,
    });
  });

  it.each([
    [{ NW_DASHBOARD_HOST: "192.0.2.1" }, /NW_DASHBOARD_HOST/],
    [{ NW_DASHBOARD_DEV_ORIGIN: "https://evil.example" }, /DEV_ORIGIN/],
    [{ NW_DASHBOARD_POLL_MS: "5" }, /POLL_MS/],
    [{ NW_DASHBOARD_MAX_CLIENTS: "1.5" }, /MAX_CLIENTS/],
    [{ PORT: "99999" }, /PORT/],
  ])("rejects %o", (env, message) => {
    expect(() => readDashboardConfig(env)).toThrow(message);
  });
});

describe("enrich", () => {
  it("parses payloads defensively", () => {
    expect(parseData('{"a":1}')).toEqual({ a: 1 });
    expect(parseData("not json")).toEqual({});
    expect(parseData("[1]")).toEqual({});
  });

  it("keeps fields the agents already send", () => {
    expect(fillMissing({ a: 1 }, { a: 2, b: 3 }, { a: "a", b: "b", c: "c" })).toEqual({
      a: 1,
      b: 3,
    });
    expect(fillMissing({ a: 1 }, null, { b: "b" })).toEqual({ a: 1 });
  });

  it("enriches only the kinds it knows", () => {
    const lookups = { decision: () => ({ confidence: 0.5 }), incident: () => ({ subject: "v-1" }) };
    expect(enrich("decision_recorded", { decision_id: 1 }, 1, lookups)).toEqual({
      decision_id: 1,
      confidence: 0.5,
    });
    expect(enrich("decision_recorded", {}, 1, lookups)).toEqual({});
    expect(enrich("incident_opened", {}, 1, lookups)).toEqual({ subject: "v-1" });
    expect(enrich("incident_opened", {}, null, lookups)).toEqual({});
    expect(enrich("model_call", { a: 1 }, 1, lookups)).toEqual({ a: 1 });
  });

  it("adds when the incident's traffic happened, and never sends the signals on", () => {
    const row = {
      subject: "v-1",
      first_seen_ms: 19_999,
      last_seen_ms: 30_999,
      signals: JSON.stringify({ window_seconds: 10, requests: 400 }),
    };
    const lookups = { decision: () => null, incident: () => row };
    expect(enrich("incident_opened", { triggers: ["high_rate"] }, 1, lookups)).toEqual({
      triggers: ["high_rate"],
      subject: "v-1",
      first_seen_ms: 19_999,
      last_seen_ms: 30_999,
      window_seconds: 10,
    });
    expect(enrich("incident_updated", { revision: 2 }, 1, lookups)).toEqual({
      revision: 2,
      last_seen_ms: 30_999,
    });
    expect(enrich("incident_closed", { reason: "quiet" }, 1, lookups)).toEqual({
      reason: "quiet",
      last_seen_ms: 30_999,
    });
    expect(incidentDetails(null)).toBeNull();
    expect(incidentDetails({ subject: "v-1", signals: "{" })).toEqual({ subject: "v-1" });
    expect(incidentDetails({ subject: "v-1", signals: 4 })).toEqual({ subject: "v-1" });
  });

  it("builds the wire event", () => {
    expect(
      toWireEvent({
        id: 4,
        type: "x",
        incident_id: null,
        action_id: null,
        data: '{"ip":"192.0.2.44"}',
        created_at_ms: 9,
      }),
    ).toEqual({
      id: 4,
      type: "x",
      incidentId: null,
      actionId: null,
      data: { ip: "192.0.2.x" },
      createdAtMs: 9,
    });
  });
});

describe("morning summary file", () => {
  const write = (content: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "nw-morning-"));
    mkdirSync(join(dir, "2026-12-17"));
    writeFileSync(join(dir, "2026-12-17", SUMMARY_FILE), content);
    return dir;
  };

  it("reads the night's summary and refuses anything else", () => {
    const good = write(JSON.stringify(morningSummary()));
    const wrongNight = write(JSON.stringify({ ...morningSummary(), night_id: "2026-12-16" }));
    const broken = write("{");
    const wrongShape = write(JSON.stringify({ night_id: "2026-12-17" }));
    const huge = write(" ".repeat(MAX_SUMMARY_BYTES + 1));
    try {
      expect(readMorningSummary(good, "2026-12-17")?.totals.incidents).toBe(6);
      expect(readMorningSummary(good, "2026-12-18")).toBeNull();
      expect(readMorningSummary(good, "../2026-12-17")).toBeNull();
      expect(readMorningSummary(null, "2026-12-17")).toBeNull();
      for (const dir of [wrongNight, broken, wrongShape, huge])
        expect(readMorningSummary(dir, "2026-12-17")).toBeNull();
    } finally {
      for (const dir of [good, wrongNight, broken, wrongShape, huge])
        rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("reader rows", () => {
  it("checks row types", () => {
    expect(toEventRow({ id: "1" })).toBeNull();
    expect(toEventRow({ id: 1 })).toEqual({
      id: 1,
      type: "unknown",
      incident_id: null,
      action_id: null,
      data: "{}",
      created_at_ms: 0,
    });
    expect(
      toTrafficRow({ id: 1, window_start_ms: 1, window_ms: 1, requests: "2", limited: 0 }),
    ).toBeNull();
    expect(toTrafficRow({ id: 1, window_start_ms: 1, window_ms: 1, requests: 2 })).toBeNull();
    expect(
      toTrafficRow({ id: 1, window_start_ms: 1, window_ms: 1, requests: 2, limited: 3 }),
    ).toEqual({
      id: 1,
      windowStartMs: 1,
      windowMs: 1,
      requests: 2,
      limited: 3,
    });
    expect(toEventRow({ id: 2, type: 5, data: null, created_at_ms: 1.5 })).toMatchObject({
      type: "unknown",
      data: "{}",
      created_at_ms: 0,
    });
  });

  it("retries opening only after a pause, and survives a failing opener", () => {
    let now = 0;
    let attempts = 0;
    const reader = new EventReader(
      "x.db",
      () => {
        attempts += 1;
        throw new Error("no file");
      },
      1000,
      () => now,
    );
    expect(reader.events(0, 10)).toEqual([]);
    expect(reader.latestEventId()).toBeNull();
    expect(reader.ready).toBe(false);
    expect(attempts).toBe(1);
    now = 1500;
    expect(reader.traffic(0, 10)).toEqual([]);
    expect(reader.eventsBetween(0, 1)).toEqual([]);
    expect(attempts).toBe(2);
    reader.close();
  });
});

describe("sse helpers", () => {
  it("picks the start cursor", () => {
    expect(startCursor("7", 3)).toBe(7);
    expect(startCursor([" 8 "], 3)).toBe(8);
    expect(startCursor("abc", 3)).toBe(3);
    expect(startCursor(undefined, undefined)).toBe(0);
  });

  it("frames one event per message", () => {
    expect(frame(ev(3, "x", { a: "b\nc" }))).toBe(
      `id: 3\ndata: ${JSON.stringify(ev(3, "x", { a: "b\nc" }))}\n\n`,
    );
  });
});

/** A response whose buffer is full until the test lets it drain. */
class FakeResponse extends EventEmitter {
  written: string[] = [];
  full = true;
  ended = false;
  get writableNeedDrain(): boolean {
    return this.full;
  }
  writeHead(): this {
    return this;
  }
  write(chunk: string): boolean {
    this.written.push(chunk);
    return !this.full;
  }
  end(): void {
    this.ended = true;
  }
}

describe("streamEvents backpressure", () => {
  it("reads nothing more until the socket drains", async () => {
    const res = new FakeResponse();
    const calls: number[] = [];
    const source = {
      events(after: number): WireEvent[] {
        calls.push(after);
        return after < 2 ? [ev(after + 1, "model_call")] : [];
      },
    };
    const controller = new AbortController();
    const done = streamEvents(
      res as unknown as ServerResponse,
      0,
      source,
      { pollMs: 5, heartbeatMs: 5, batch: 1, headers: {} },
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toEqual([0]);
    expect(res.written.filter((w) => w.startsWith(": heartbeat"))).toEqual([]);
    res.full = false;
    res.emit("drain");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls.slice(0, 3)).toEqual([0, 1, 2]);
    controller.abort();
    await done;
    expect(res.ended).toBe(true);
    expect(res.written.filter((w) => w.startsWith("id: ")).length).toBe(2);
  });
});

describe("static paths", () => {
  it("stays inside the web folder", () => {
    expect(resolveStatic("/srv/web", "/")).toMatchObject({
      file: "/srv/web/index.html",
      immutable: false,
    });
    expect(resolveStatic("/srv/web", "/assets/a.js?v=1")).toMatchObject({
      file: "/srv/web/assets/a.js",
      immutable: true,
    });
    expect(resolveStatic("/srv/web", "/../secret.js")).toBeNull();
    expect(resolveStatic("/srv/web", "/%2e%2e/x.js")).toBeNull();
    expect(resolveStatic("/srv/web", "/sub/../a.css")).toMatchObject({ file: "/srv/web/a.css" });
    expect(resolveStatic("/srv/web", "/a.db")).toBeNull();
    expect(resolveStatic("/srv/web", "/%E0%A4%A")).toBeNull();
    expect(resolveStatic("/srv/web", "/a%00.js")).toBeNull();
  });
});
