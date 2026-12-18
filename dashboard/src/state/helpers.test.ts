import { describe, expect, it } from "vitest";
import { T0, morningSummary, nightStory } from "../testing/fixtures.js";
import { actionWords, safeUrl, specFor, stepNode } from "./event-map.js";
import { graphEdges, graphNodes } from "./graph.js";
import { HIDDEN, isSecretField, maskDeep, maskText } from "./mask.js";
import { nightIdFor, nightWindow } from "./night.js";
import { IDLE_NODES, initialState, removeLimit } from "./ops.js";
import { asPayload, bool, firstText, list, num, text } from "./payload.js";
import { TRAFFIC_HORIZON_MS, applyTraffic, rowToSeconds } from "./traffic.js";
import { replay } from "./reducer.js";
import { summarize } from "./summary.js";
import {
  parseEventMessage,
  parseSummaryResponse,
  parseTrafficRows,
  parseWireEvent,
} from "./wire.js";

describe("masking", () => {
  it.each([
    ["from 203.0.113.101 now", "from 203.0.113.x now"],
    ["198.51.100.7,192.0.2.1", "198.51.100.x,192.0.2.x"],
    ["v1.2.3 build", "v1.2.3 build"],
    ["addr 2001:db8:85a3::8a2e:370:7334", "addr 2001:db8:x:x"],
    ["time 12:30:45", "time 12:30:45"],
    ["no address here", "no address here"],
  ])("masks %s", (input, output) => {
    expect(maskText(input)).toBe(output);
  });

  it("hides secret fields and masks nested strings", () => {
    expect(
      maskDeep({
        key: "sk-fake",
        decoy_token: "x",
        nested: [{ ip: "203.0.113.9" }, 4, null],
        ok: true,
      }),
    ).toEqual({
      key: HIDDEN,
      decoy_token: HIDDEN,
      nested: [{ ip: "203.0.113.x" }, 4, null],
      ok: true,
    });
    expect(isSecretField("key_id")).toBe(false);
    expect(isSecretField("Authorization")).toBe(true);
  });

  it("stops at a safe depth", () => {
    let deep: unknown = "203.0.113.1";
    for (let i = 0; i < 12; i += 1) deep = { a: deep };
    expect(JSON.stringify(maskDeep(deep))).toContain("203.0.113.1");
  });
});

describe("payload readers", () => {
  const data = { s: "x", blank: " ", n: 3, nan: Number.NaN, b: false, l: ["a", 1, "b"] };

  it("read what is there and nothing else", () => {
    expect(text(data, "s")).toBe("x");
    expect(text(data, "blank")).toBeNull();
    expect(text(data, "n")).toBe("3");
    expect(text(data, "nan")).toBeNull();
    expect(text(data, "b")).toBeNull();
    expect(num(data, "n")).toBe(3);
    expect(num(data, "s")).toBeNull();
    expect(bool(data, "b")).toBe(false);
    expect(bool(data, "n")).toBeNull();
    expect(list(data, "l")).toEqual(["a", "b"]);
    expect(list(data, "s")).toEqual([]);
    expect(firstText(data, ["missing", "s"])).toBe("x");
    expect(firstText(data, ["missing"])).toBeNull();
    expect(asPayload([1])).toEqual({});
    expect(asPayload(null)).toEqual({});
    expect(asPayload({ a: 1 })).toEqual({ a: 1 });
  });
});

describe("event map helpers", () => {
  it("maps steps to nodes", () => {
    expect(stepNode("analyse")).toBe("analyst");
    expect(stepNode("RESPOND")).toBe("responder");
    expect(stepNode("unknown")).toBeNull();
    expect(stepNode("constructor")).toBeNull();
    expect(stepNode(null)).toBeNull();
    // Both workflows end with an `output` step: the Responder's for incidents, the PR's for fixes.
    expect(stepNode("output")).toBe("responder");
    expect(stepNode("output", "incident")).toBe("responder");
    expect(stepNode("output", "fix")).toBe("pr");
    expect(stepNode("prepare", "fix")).toBe("fixer");
  });

  it("words actions", () => {
    expect(actionWords("slow_down")).toBe("slow down");
    expect(actionWords("brand_new")).toBe("brand new");
    expect(actionWords(null)).toBe("act");
  });

  it("accepts only https links", () => {
    expect(safeUrl("https://github.example/pr/1")).toBe("https://github.example/pr/1");
    expect(safeUrl("http://x")).toBeNull();
    expect(safeUrl('https://x/"><script>')).toBeNull();
    expect(safeUrl(null)).toBeNull();
  });

  it("finds only its own kinds", () => {
    expect(specFor("decision_recorded")?.source).toBe("agents/src/db/decisions.ts");
    expect(specFor("toString")).toBeUndefined();
  });
});

describe("graph", () => {
  it("lays out every agent and animates arrows into working boxes", () => {
    const statuses = { ...IDLE_NODES, judge: "active" as const };
    expect(graphNodes(statuses).map((n) => n.id)).toEqual([
      "sentinel",
      "analyst",
      "commander",
      "responder",
      "fixer",
      "judge",
      "pr",
      "reporter",
    ]);
    const edges = graphEdges(statuses);
    expect(edges.filter((e) => e.animated).map((e) => e.id)).toEqual(["fixer-judge"]);
    expect(edges).toHaveLength(7);
  });
});

describe("nights", () => {
  it("runs from noon UTC to noon UTC", () => {
    expect(nightWindow("2026-12-17")).toEqual({
      nightId: "2026-12-17",
      fromMs: Date.UTC(2026, 11, 17, 12),
      toMs: Date.UTC(2026, 11, 18, 12),
    });
    expect(nightIdFor(T0)).toBe("2026-12-17");
    expect(nightIdFor(Date.UTC(2026, 11, 18, 3))).toBe("2026-12-17");
    expect(nightIdFor(Date.UTC(2026, 11, 18, 13))).toBe("2026-12-18");
  });

  it("uses the same rules as the agents, time zone included", () => {
    const kolkata = { timeZone: "Asia/Kolkata", cutoff: "12:00" };
    expect(nightWindow("2026-12-17", kolkata)).toEqual({
      nightId: "2026-12-17",
      fromMs: Date.UTC(2026, 11, 17, 6, 30),
      toMs: Date.UTC(2026, 11, 18, 6, 30),
    });
    expect(nightIdFor(Date.UTC(2026, 11, 17, 11, 30), kolkata)).toBe("2026-12-17");
    expect(nightIdFor(Date.UTC(2026, 11, 17, 13), kolkata)).toBe("2026-12-17");
    const newYork = { timeZone: "America/New_York", cutoff: "12:00" };
    expect(nightWindow("2026-03-07", newYork)?.toMs).toBe(Date.UTC(2026, 2, 8, 16));
  });

  it("rejects dates that do not exist", () => {
    expect(nightWindow("2026-02-30")).toBeNull();
    expect(nightWindow("yesterday")).toBeNull();
    expect(nightWindow("all")?.fromMs).toBe(0);
  });
});

describe("traffic", () => {
  it("spreads a window over its seconds", () => {
    const row = { id: 1, windowStartMs: 10_500, windowMs: 2000, requests: 10, limited: 4 };
    expect(rowToSeconds(row)).toEqual([
      { atMs: 10_000, requests: 5, limited: 2 },
      { atMs: 11_000, requests: 5, limited: 2 },
    ]);
    expect(
      rowToSeconds({ id: 1, windowStartMs: 0, windowMs: 100, requests: 3, limited: 0 }),
    ).toHaveLength(1);
  });

  it("adds rows up the same way however they are paged, and ignores repeats", () => {
    const rows = [
      { id: 1, windowStartMs: T0, windowMs: 1000, requests: 4, limited: 0 },
      { id: 2, windowStartMs: T0, windowMs: 1000, requests: 6, limited: 3 },
      { id: 3, windowStartMs: T0 + 1000, windowMs: 1000, requests: 2, limited: 1 },
    ];
    const once = applyTraffic(initialState(), rows);
    const paged = applyTraffic(applyTraffic(initialState(), rows.slice(0, 1)), rows);
    expect(paged).toEqual(once);
    expect(once.traffic).toEqual([
      { atMs: T0, requests: 10, limited: 3 },
      { atMs: T0 + 1000, requests: 2, limited: 1 },
    ]);
    expect(once.trafficCursor).toBe(3);
    expect(applyTraffic(once, rows)).toBe(once);
  });

  it("keeps only the recent horizon", () => {
    const state = applyTraffic(initialState(), [
      { id: 1, windowStartMs: T0, windowMs: 1000, requests: 1, limited: 0 },
      { id: 2, windowStartMs: T0 + TRAFFIC_HORIZON_MS, windowMs: 1000, requests: 1, limited: 0 },
    ]);
    expect(state.traffic.map((p) => p.atMs)).toEqual([T0 + TRAFFIC_HORIZON_MS]);
  });

  it("keeps a slowed-down flood visible: refused requests stay in the series", () => {
    // 50 req/s, then a limit: the shop serves 2 and refuses 48 each second.
    const state = applyTraffic(initialState(), [
      { id: 1, windowStartMs: T0, windowMs: 1000, requests: 50, limited: 0 },
      { id: 2, windowStartMs: T0 + 1000, windowMs: 1000, requests: 2, limited: 48 },
    ]);
    expect(state.traffic.map((p) => p.requests + p.limited)).toEqual([50, 50]);
    expect(state.traffic[1]).toEqual({ atMs: T0 + 1000, requests: 2, limited: 48 });
  });
});

describe("wire parsing", () => {
  const good = {
    id: 1,
    type: "x",
    incidentId: null,
    actionId: "a",
    data: { k: 1 },
    createdAtMs: 5,
  };

  it("accepts well-formed events", () => {
    expect(parseWireEvent(good)).toEqual(good);
    expect(parseWireEvent({ ...good, data: "nope" })?.data).toEqual({});
    expect(parseEventMessage(JSON.stringify(good))).toEqual(good);
  });

  it.each([
    { ...good, id: 0 },
    { ...good, id: "1" },
    { ...good, type: 3 },
    { ...good, createdAtMs: 1.5 },
    { ...good, incidentId: "2" },
    { ...good, actionId: 4 },
  ])("drops %o", (bad) => {
    expect(parseWireEvent(bad)).toBeNull();
  });

  it("drops messages that are not JSON", () => {
    expect(parseEventMessage("{")).toBeNull();
  });

  it("keeps only valid traffic rows", () => {
    expect(
      parseTrafficRows({
        rows: [
          { id: 1, windowStartMs: 2, windowMs: 1000, requests: 3, limited: 5 },
          { id: "1", windowStartMs: 2, windowMs: 1000, requests: 3 },
          // An API without the column: nothing was refused.
          { id: 2, windowStartMs: 2, windowMs: 1000, requests: 3 },
          { id: 3, windowStartMs: 2, windowMs: 1000, requests: 3, limited: "5" },
        ],
      }),
    ).toEqual([
      { id: 1, windowStartMs: 2, windowMs: 1000, requests: 3, limited: 5 },
      { id: 2, windowStartMs: 2, windowMs: 1000, requests: 3, limited: 0 },
    ]);
    expect(parseTrafficRows({})).toEqual([]);
  });

  it("reads summary responses with or without the Reporter's summary", () => {
    const summary = summarize(replay(nightStory()), "2026-12-17");
    expect(parseSummaryResponse({ summary })).toEqual({ summary, morning: null });
    const both = parseSummaryResponse({ summary, morning: morningSummary() });
    expect(both?.morning?.headline_facts.attacks_stopped).toBe(3);
    expect(parseSummaryResponse({ summary: { ...summary, counters: {} } })).toBeNull();
    expect(parseSummaryResponse({ summary, morning: { night_id: "x" } })).toBeNull();
    expect(parseSummaryResponse("nope")).toBeNull();
  });
});

describe("ops", () => {
  it("removing a limit that is not there changes nothing", () => {
    const state = initialState();
    expect(removeLimit(state, "x")).toBe(state);
  });
});
