import { describe, expect, it } from "vitest";
import { T0, ev, nightStory } from "../testing/fixtures.js";
import { EVENT_MAP } from "./event-map.js";
import { initialState } from "./ops.js";
import { MAX_ACTIVITY, MAX_OTHER, describeOther, reduce, replay } from "./reducer.js";
import type { DashboardState, WireEvent } from "./types.js";

const incident = (state: DashboardState, id = 1) => {
  const found = state.incidents[id];
  if (found === undefined) throw new Error(`no incident ${String(id)}`);
  return found;
};

describe("reduce: replay determinism", () => {
  const events = nightStory();

  it("gives the same state for the same events, every time", () => {
    expect(replay(events)).toEqual(replay(events));
    expect(JSON.parse(JSON.stringify(replay(events)))).toEqual(replay(events));
  });

  it("does not depend on how the events were batched", () => {
    for (const cut of [1, 5, 11, 22]) {
      const chunked = replay(events.slice(cut), replay(events.slice(0, cut)));
      expect(chunked).toEqual(replay(events));
    }
  });

  it("ignores repeated and older events, as on an SSE reconnect", () => {
    const redelivered = [...events.slice(0, 12), ...events.slice(6), ...events.slice(3, 9)];
    expect(replay(redelivered)).toEqual(replay(events));
  });

  it("never touches the state it is given", () => {
    const before = replay(events.slice(0, 10));
    const snapshot = JSON.stringify(before);
    replay(events.slice(10), before);
    expect(JSON.stringify(before)).toBe(snapshot);
  });
});

describe("reduce: the night story", () => {
  const state = replay(nightStory());

  it("moves incident 1 through the whole pipeline", () => {
    expect(incident(state).nodes).toEqual({
      sentinel: "done",
      analyst: "done",
      commander: "done",
      responder: "done",
      fixer: "done",
      judge: "done",
      pr: "done",
      reporter: "idle",
    });
    expect(state.reporter).toBe("done");
    expect(state.currentIncidentId).toBe(1);
  });

  it("keeps the decision with the evidence masked", () => {
    const i = incident(state);
    expect(i).toMatchObject({
      subject: "203.0.113.x",
      verdict: "attack",
      confidence: 0.92,
      attackType: "password_guessing",
      proposedAction: "trap",
      finalAction: "slow_down",
      finalDurationSeconds: 900,
      policyRules: ["trap_needs_two_signals"],
      status: "acted",
      firstSeenMs: T0,
      notes: null,
    });
    expect(i.evidence).toBe("212 failed logins from 203.0.113.x in 10 seconds");
  });

  it("tracks limits and traps with their expiry", () => {
    expect(state.limits["a-1"]).toEqual({
      key: "a-1",
      kind: "slow_down",
      target: "203.0.113.x",
      incidentId: 1,
      startedAtMs: T0 + 6000,
      expiresAtMs: T0 + 900_000,
      status: "active",
    });
    expect(state.limits["trap:v-42"]).toMatchObject({ kind: "trap", expiresAtMs: T0 + 600_000 });
  });

  it("records the crash and the resume", () => {
    expect(state.crash).toEqual({
      phase: "resumed",
      step: "respond",
      stepIndex: 3,
      totalSteps: 4,
      incidentId: 1,
      stoppedAtMs: T0 + 7000,
      resumedAtMs: T0 + 9000,
    });
  });

  it("follows the fix to its pull request", () => {
    expect(state.latestFixIncidentId).toBe(1);
    expect(incident(state).fix).toMatchObject({
      status: "pr_opened",
      weakness: "no login rate limit",
      endpoint: "/auth/login",
      branch: "fix/incident-1",
      tirionSummary: "added a login limit",
      sonarGate: "passed",
      sonarUrl: "https://sonarcloud.example/gate",
      prUrl: "https://github.example/pr/7",
      checks: [
        { name: "tests pass", passed: true, detail: null },
        { name: "lint clean", passed: true, detail: "0 problems" },
      ],
    });
  });

  it("counts the night", () => {
    expect(state.counters).toMatchObject({
      events: 23,
      incidents: 1,
      decisions: 1,
      actionsApplied: 1,
      trapsSet: 1,
      decoyHits: 1,
      fixesRequested: 1,
      prsOpened: 1,
      modelCalls: 4,
      processStarts: 2,
      crashes: 1,
      resumes: 1,
      reportsWritten: 1,
    });
    expect(state.report).toMatchObject({
      nightId: "2026-12-17",
      delivered: true,
      costSavedUsd: 12.5,
    });
    expect(state.firstEventMs).toBe(T0 + 1000);
    expect(state.lastEventMs).toBe(T0 + 23_000);
    expect(state.lastEventId).toBe(23);
  });

  it("puts unknown kinds in the other activity feed, masked", () => {
    expect(state.other).toHaveLength(1);
    expect(state.other[0]?.text).toBe('brand new kind {"foo":"198.51.100.x"}');
    expect(state.activity).toHaveLength(22);
  });
});

type Row = readonly [string, readonly WireEvent[], (state: DashboardState) => void];

const opened = ev(1, "incident_opened", { triggers: ["high_rate"], subject_kind: "visitor" });

const ROWS: readonly Row[] = [
  [
    "incident_updated bumps the revision and keeps triggers when none are sent",
    [opened, ev(2, "incident_updated", { revision: 2 }), ev(3, "incident_updated", {})],
    (s) => {
      expect(incident(s)).toMatchObject({ revision: 3, triggers: ["high_rate"] });
    },
  ],
  [
    "incident_updated replaces triggers when sent",
    [opened, ev(2, "incident_updated", { revision: 2, triggers: ["many_errors"] })],
    (s) => {
      expect(incident(s).triggers).toEqual(["many_errors"]);
    },
  ],
  [
    "incident_status escalated counts once and lands in needs-you",
    [
      opened,
      ev(2, "incident_status", { status: "escalated", reason: "3 failures" }),
      ev(3, "incident_status", { status: "escalated" }),
    ],
    (s) => {
      expect(s.counters.escalations).toBe(1);
      expect(incident(s).status).toBe("escalated");
    },
  ],
  [
    "incident_status fix_requested makes the Fixer active",
    [opened, ev(2, "incident_status", { status: "fix_requested", reason: "weak spot" })],
    (s) => {
      expect(incident(s).nodes.fixer).toBe("active");
    },
  ],
  [
    "incident_status without a status reads as open",
    [opened, ev(2, "incident_status", {})],
    (s) => {
      expect(incident(s).status).toBe("open");
    },
  ],
  [
    "incident_closed closes the incident",
    [opened, ev(2, "incident_closed", { status: "closed", reason: "quiet" })],
    (s) => {
      expect(incident(s)).toMatchObject({ status: "closed", closedAtMs: T0 + 2000 });
    },
  ],
  [
    "an event for an incident whose opening is not in view creates a placeholder",
    [ev(5, "incident_status", { status: "watching" }, { incidentId: 9 })],
    (s) => {
      expect(incident(s, 9)).toMatchObject({ status: "watching", openedAtMs: T0 + 5000 });
      expect(incident(s, 9).nodes.responder).toBe("done");
    },
  ],
  [
    "model_call from an unknown agent only counts",
    [opened, ev(2, "model_call", { agent: "reporter" }), ev(3, "model_call", {})],
    (s) => {
      expect(s.counters.modelCalls).toBe(2);
      expect(incident(s).nodes.analyst).toBe("active");
    },
  ],
  [
    "workflow_failed turns the active node red",
    [opened, ev(2, "workflow_failed", { attempts: 1, problem: "boom" })],
    (s) => {
      expect(incident(s).nodes.analyst).toBe("failed");
      expect(s.counters.workflowFailures).toBe(1);
      expect(s.activity.at(-1)?.text).toBe("Workflow for incident 1 failed (attempt 1): boom");
    },
  ],
  [
    "action_starting without an expiry shows no limit",
    [opened, ev(2, "action_starting", { kind: "watch", target: "v-1", expires_at_ms: null })],
    (s) => {
      expect(s.limits).toEqual({});
      expect(incident(s).nodes.responder).toBe("active");
    },
  ],
  [
    "action_done carries its own expiry when the starting event is missing",
    [
      ev(
        2,
        "action_done",
        { kind: "trap", target: "v-1", expires_at_ms: T0 + 5000 },
        { actionId: null },
      ),
    ],
    (s) => {
      expect(s.limits["trap:v-1"]).toMatchObject({ status: "active", expiresAtMs: T0 + 5000 });
    },
  ],
  [
    "action_recorded marks the Responder done without a limit",
    [opened, ev(2, "action_recorded", { kind: "escalate", target: "v-1" }, { actionId: "x" })],
    (s) => {
      expect(incident(s).nodes.responder).toBe("done");
      expect(s.counters.actionsApplied).toBe(1);
      expect(s.limits).toEqual({});
    },
  ],
  [
    "action_failed removes the limit and turns the Responder red",
    [
      opened,
      ev(
        2,
        "action_starting",
        { kind: "slow_down", target: "v-1", expires_at_ms: T0 + 9e5 },
        { actionId: "b" },
      ),
      ev(
        3,
        "action_failed",
        { kind: "slow_down", target: "v-1", error: "shop down" },
        { actionId: "b" },
      ),
    ],
    (s) => {
      expect(s.limits).toEqual({});
      expect(incident(s).nodes.responder).toBe("failed");
      expect(s.counters.actionsFailed).toBe(1);
      expect(s.activity.at(-1)?.text).toBe("Responder could not slow down on v-1: shop down");
    },
  ],
  [
    "action_expired removes the limit",
    [
      ev(
        2,
        "action_starting",
        { kind: "slow_down", target: "v-1", expires_at_ms: T0 + 9e5 },
        { actionId: "b" },
      ),
      ev(3, "action_expired", { kind: "slow_down", target: "v-1" }, { actionId: "b" }),
      ev(4, "action_expired", { kind: "slow_down", target: "v-1" }, { actionId: "b" }),
    ],
    (s) => {
      expect(s.limits).toEqual({});
      expect(s.counters.limitsExpired).toBe(2);
    },
  ],
  [
    "action_reconciled follows its status",
    [
      ev(
        2,
        "action_starting",
        { kind: "slow_down", target: "v-1", expires_at_ms: T0 + 9e5 },
        { actionId: "b" },
      ),
      ev(
        3,
        "action_reconciled",
        { kind: "slow_down", target: "v-1", status: "done" },
        { actionId: "b" },
      ),
      ev(
        4,
        "action_starting",
        { kind: "trap", target: "v-2", expires_at_ms: T0 + 9e5 },
        { actionId: "c" },
      ),
      ev(5, "action_reconciled", { kind: "trap", status: "failed" }, { actionId: "c" }),
      ev(6, "action_reconciled", { status: "expired" }, { actionId: "b" }),
      ev(7, "action_reconciled", { status: "starting" }, { actionId: "d" }),
    ],
    (s) => {
      expect(s.limits).toEqual({});
      expect(s.counters).toMatchObject({ actionsApplied: 1, actionsFailed: 1, limitsExpired: 1 });
      expect(s.activity.at(-1)?.text).toBe(
        "Responder checked an action against the shop: starting",
      );
    },
  ],
  [
    "process_stopped_detected shows the stop and falls back to the event's time",
    [ev(4, "process_stopped_detected", { incident_id: 3 }, { incidentId: null })],
    (s) => {
      expect(s.crash).toEqual({
        phase: "stopped",
        step: null,
        stepIndex: null,
        totalSteps: null,
        incidentId: 3,
        stoppedAtMs: T0 + 4000,
        resumedAtMs: null,
      });
    },
  ],
  [
    "incident_resumed without a stop or a known step still shows the resume",
    [opened, ev(3, "incident_resumed", { step: "warp" })],
    (s) => {
      expect(s.crash).toMatchObject({ phase: "resumed", step: "warp", stoppedAtMs: T0 + 3000 });
      expect(s.counters.resumes).toBe(1);
    },
  ],
  [
    "incident_resumed reuses the step from the stop",
    [
      opened,
      ev(2, "process_stopped_detected", { step: "decide", step_index: 2, total_steps: 4 }),
      ev(3, "incident_resumed", {}),
    ],
    (s) => {
      expect(s.crash).toMatchObject({
        phase: "resumed",
        step: "decide",
        stepIndex: 2,
        totalSteps: 4,
      });
      expect(incident(s).nodes.commander).toBe("active");
    },
  ],
  [
    "decoy_key_rotated counts, never shows the key",
    [ev(1, "decoy_key_rotated", { key_id: "k2", value: "sk-fake" }, { incidentId: null })],
    (s) => {
      expect(s.counters.decoyKeyRotations).toBe(1);
      expect(JSON.stringify(s)).not.toContain("sk-fake");
    },
  ],
  [
    "visitor_trapped without its expiry goes to other activity",
    [ev(1, "visitor_trapped", { visitor: "v-1" }, { incidentId: null })],
    (s) => {
      expect(s.limits).toEqual({});
      expect(s.other[0]?.text).toBe('visitor trapped (unexpected details) {"visitor":"v-1"}');
    },
  ],
  [
    "trap_expired removes the trap by action ID or visitor",
    [
      ev(1, "visitor_trapped", { visitor: "v-1", expires_at_ms: T0 + 9e5 }, { incidentId: null }),
      ev(2, "visitor_trapped", { visitor: "v-2", expires_at_ms: T0 + 9e5 }, { actionId: "t2" }),
      ev(3, "trap_expired", { visitor: "v-1" }, { incidentId: null }),
      ev(4, "trap_expired", {}, { actionId: "t2" }),
      ev(5, "trap_expired", {}, { incidentId: null }),
    ],
    (s) => {
      expect(s.limits).toEqual({});
      expect(s.counters.limitsExpired).toBe(2);
      expect(s.other).toHaveLength(1);
    },
  ],
  [
    "tirion_run_finished not ok fails the Fixer",
    [opened, ev(2, "fix_started", {}), ev(3, "tirion_run_finished", { ok: false })],
    (s) => {
      expect(incident(s).fix).toMatchObject({
        status: "failed",
        failure: "Tirion did not finish the fix",
      });
      expect(incident(s).nodes.fixer).toBe("failed");
    },
  ],
  [
    "a failed Judge check turns the Judge red, and a later pass replaces it",
    [
      opened,
      ev(2, "judge_check", { name: "tests pass", passed: false }),
      ev(3, "judge_check", { check: "lint", passed: true }),
    ],
    (s) => {
      expect(incident(s).nodes.judge).toBe("failed");
      expect(incident(s).fix?.checks).toHaveLength(2);
    },
  ],
  [
    "judge_check and sonar_gate with bad payloads go to other activity",
    [
      opened,
      ev(2, "judge_check", { check: "x" }),
      ev(3, "sonar_gate", { status: "green" }),
      ev(4, "tirion_run_finished", { ok: "yes" }),
    ],
    (s) => {
      expect(s.other.map((o) => o.type)).toEqual([
        "judge_check",
        "sonar_gate",
        "tirion_run_finished",
      ]);
      expect(incident(s).fix).toBeNull();
    },
  ],
  [
    "a failed quality gate turns the Judge red",
    [opened, ev(2, "sonar_gate", { status: "failed" })],
    (s) => {
      expect(incident(s).fix?.sonarGate).toBe("failed");
      expect(incident(s).nodes.judge).toBe("failed");
    },
  ],
  [
    "pr_opened drops links that are not https",
    [opened, ev(2, "pr_opened", { url: "javascript:alert(1)" })],
    (s) => {
      expect(incident(s).fix?.prUrl).toBeNull();
      expect(incident(s).nodes.pr).toBe("done");
    },
  ],
  [
    "fix_failed marks the named stage red",
    [
      opened,
      ev(2, "fix_failed", { reason: "gate failed", stage: "sonar" }),
      ev(3, "fix_failed", {}),
    ],
    (s) => {
      expect(incident(s).nodes.judge).toBe("failed");
      expect(incident(s).nodes.fixer).toBe("failed");
      expect(incident(s).fix?.failure).toBe("the fix failed");
      expect(s.counters.fixesFailed).toBe(2);
    },
  ],
  [
    "fix events without an incident are ignored but still listed",
    [ev(2, "fix_started", {}, { incidentId: null })],
    (s) => {
      expect(s.latestFixIncidentId).toBeNull();
      expect(s.activity).toHaveLength(1);
    },
  ],
  [
    "report_delivered without a report, not ok, turns the Reporter red",
    [ev(1, "report_delivered", { ok: false }, { incidentId: null })],
    (s) => {
      expect(s.reporter).toBe("failed");
      expect(s.report).toMatchObject({ delivered: false, channel: null });
    },
  ],
  [
    "a kind named like an Object property is still unknown",
    [ev(1, "constructor", {}, { incidentId: null }), ev(2, "__proto__", {}, { incidentId: null })],
    (s) => {
      expect(s.other.map((o) => o.text)).toEqual(["constructor", "  proto  "]);
    },
  ],
];

describe("reduce: event table", () => {
  it.each(ROWS)("%s", (_name, events, check) => {
    check(replay(events));
  });

  it("handles every kind the main line will emit", () => {
    const expected = [
      "process_started",
      "process_stopped_detected",
      "incident_resumed",
      "decoy_hit",
      "decoy_key_rotated",
      "visitor_trapped",
      "trap_expired",
      "fix_requested",
      "fix_started",
      "tirion_run_finished",
      "judge_check",
      "pr_opened",
      "sonar_gate",
      "fix_failed",
      "report_written",
      "report_delivered",
    ];
    for (const kind of expected) expect(Object.keys(EVENT_MAP)).toContain(kind);
  });

  it("never throws on any kind with an empty or odd payload", () => {
    const odd: readonly Record<string, unknown>[] = [
      {},
      { status: 5, triggers: "x", expires_at_ms: "soon", ok: 1, step: [] },
    ];
    for (const kind of [...Object.keys(EVENT_MAP), "nope"]) {
      for (const data of odd) {
        expect(() => replay([opened, ev(2, kind, data, { actionId: "q" })])).not.toThrow();
        expect(() => replay([ev(2, kind, data, { incidentId: null })])).not.toThrow();
      }
    }
  });

  it("keeps the feeds short", () => {
    const many = Array.from({ length: 100 }, (_, i) =>
      ev(i + 1, i % 2 === 0 ? "model_call" : "mystery", {}, { incidentId: null }),
    );
    const s = replay(many);
    expect(s.activity).toHaveLength(MAX_ACTIVITY);
    expect(s.other).toHaveLength(MAX_OTHER);
    expect(s.activity.at(-1)?.id).toBe(99);
  });

  it("shortens long payloads in the other feed", () => {
    const text = describeOther(ev(1, "x", { long: "y".repeat(500) }), false);
    expect(text.length).toBe(122);
    expect(text.endsWith("...")).toBe(true);
  });

  it("starts empty", () => {
    expect(reduce(initialState(), ev(0, "model_call"))).toEqual(initialState());
  });
});
