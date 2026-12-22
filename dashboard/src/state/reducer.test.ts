import { readFileSync } from "node:fs";
import { BLOCKING_ACTIONS } from "@night-watch/shared";
import { SHOP_CHANGING_KINDS } from "./handler-kit.js";
import { describe, expect, it } from "vitest";
import { T0, ev, nightStory } from "../testing/fixtures.js";
import { AUDIT_KINDS, EVENT_MAP } from "./event-map.js";
import { initialState } from "./ops.js";
import { MAX_ACTIVITY, MAX_OTHER, describeOther, reduce, replay } from "./reducer.js";
import type { DashboardState, WireEvent } from "./types.js";

const incident = (state: DashboardState, id = 1) => {
  const found = state.incidents[id];
  if (found === undefined) throw new Error(`no incident ${String(id)}`);
  return found;
};

describe("actions that change the shop", () => {
  it("are the shared blocking actions", () => {
    expect(SHOP_CHANGING_KINDS).toEqual(BLOCKING_ACTIONS);
  });
});

describe("the SSH watch on the screen", () => {
  it("counts SSH incidents, intrusions, blocks and lockdowns", () => {
    const state = replay([
      ev(1, "incident_opened", { triggers: ["ssh_intrusion"], subject_kind: "address" }),
      ev(
        2,
        "incident_opened",
        { triggers: ["ssh_guessing"], subject_kind: "address" },
        { incidentId: 2 },
      ),
      ev(
        3,
        "action_done",
        { kind: "ssh_block", target: "203.0.113.9", status: "done" },
        { actionId: "b" },
      ),
      ev(
        4,
        "action_done",
        { kind: "ssh_lockdown", target: "*", status: "done" },
        { actionId: "l" },
      ),
      ev(5, "ssh_trap_restarted", { boot_id: "x" }),
    ]);
    expect(state.counters).toMatchObject({
      incidents: 2,
      sshIncidents: 2,
      sshIntrusions: 1,
      sshBlocks: 1,
      sshLockdowns: 1,
      actionsApplied: 0,
    });
    const texts = state.activity.map((a) => a.text);
    expect(texts).toContain("Responder applied: SSH lockdown on *");
    expect(texts).toContain("Responder applied: SSH block on 203.0.113.x");
  });

  it("shows the decoy's warning about private and Docker gateway addresses", () => {
    const state = replay([
      ev(1, "ssh_address_warning", { address: "172.18.0.1", gateway: true }, { incidentId: null }),
      ev(2, "ssh_address_warning", { address: "10.0.0.5", gateway: false }, { incidentId: null }),
      ev(3, "ssh_address_warning", {}, { incidentId: null }),
    ]);
    expect(state.activity.map((a) => a.text)).toEqual([
      "Warning: the SSH decoy saw a connection from Docker's gateway 172.18.0.x instead of the client's own address; the allowlist ignores it, so attackers arriving this way would go unseen",
      "Warning: the SSH decoy saw a connection from the private address 10.0.0.x; the allowlist ignores it, so attackers arriving this way would go unseen",
      "Warning: the SSH decoy saw a connection from the private address; the allowlist ignores it, so attackers arriving this way would go unseen",
    ]);
  });
});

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
      policyRules: ["shared_browsing_never_trapped"],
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
      target: "v-7",
      incidentId: 1,
      startedAtMs: T0 + 6000,
      expiresAtMs: T0 + 900_000,
      status: "active",
    });
    // The trap action and its visitor_trapped event describe one limit.
    expect(state.limits["t-1"]).toMatchObject({
      kind: "trap",
      target: "v-42",
      incidentId: 2,
      expiresAtMs: T0 + 600_000,
    });
    expect(Object.keys(state.limits).sort()).toEqual(["a-1", "t-1"]);
  });

  it("records the crash and the resume", () => {
    expect(state.crash).toEqual({
      phase: "resumed",
      step: "respond",
      stepIndex: 3,
      totalSteps: 4,
      incidentId: 1,
      stoppedAtMs: T0 + 8000,
      resumedAtMs: T0 + 9000,
    });
  });

  it("follows the fix to its pull request", () => {
    expect(state.latestFixIncidentId).toBe(1);
    expect(incident(state).fix).toMatchObject({
      status: "pr_opened",
      weakness: "password_guessing",
      endpoint: "/auth/login",
      branch: "night-watch/fix-incident-1",
      tirionSummary: "Tirion finished attempt 1",
      sonarGate: "passed",
      sonarUrl: "https://sonarcloud.example/gate",
      ciFailedStep: null,
      prUrl: "https://github.example/pr/7",
      checks: [
        { name: "tests", passed: true, detail: null },
        { name: "lint", passed: true, detail: "0 problems" },
      ],
    });
  });

  it("counts the night", () => {
    expect(state.counters).toMatchObject({
      events: 25,
      incidents: 1,
      decisions: 1,
      actionsApplied: 2,
      watchDecisions: 0,
      trapsSet: 1,
      // One decoy_hit event with one page hit and one key use.
      decoyHits: 1,
      decoyKeyUses: 1,
      fixesRequested: 1,
      prsOpened: 1,
      modelCalls: 4,
      processStarts: 2,
      crashes: 1,
      resumes: 1,
      reportsWritten: 1,
    });
    expect(state.report).toEqual({
      nightId: "2026-12-17",
      path: "runs/2026-12-17/morning-report.md",
      writtenAtMs: T0 + 24_000,
      writer: "template",
      delivered: true,
      channel: "discord",
      savings: { blockedRequests: 400, trappedRequests: 12, computeSeconds: 2, megabytes: 0.4 },
    });
    expect(state.firstEventMs).toBe(T0 + 1000);
    expect(state.lastEventMs).toBe(T0 + 25_000);
    expect(state.lastEventId).toBe(25);
  });

  it("puts unknown kinds in the other activity feed, masked", () => {
    expect(state.other).toHaveLength(1);
    expect(state.other[0]?.text).toBe('brand new kind {"foo":"198.51.100.x"}');
    expect(state.activity).toHaveLength(24);
  });

  it("words the crash, the resume and the trap from the real payloads", () => {
    const lines = state.activity.map((a) => a.text);
    expect(lines).toContain("Night Watch started (pid 102), 1 unfinished workflow(s) to pick up");
    expect(lines).toContain(
      "Night Watch found it had stopped without a clean shutdown at step respond of incident 1",
    );
    expect(lines).toContain("Incident 1 picked up again from step respond");
    expect(lines).toContain("Decoy key used by v-42 on /admin/backup");
    expect(lines).toContain("Morning report written (template)");
    expect(lines).toContain("Morning report delivered (discord)");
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
    "action_recorded marks the Responder done without a limit, and applies nothing",
    [opened, ev(2, "action_recorded", { kind: "escalate", target: "v-1" }, { actionId: "x" })],
    (s) => {
      expect(incident(s).nodes.responder).toBe("done");
      expect(s.counters).toMatchObject({ actionsApplied: 0, watchDecisions: 0 });
      expect(s.limits).toEqual({});
    },
  ],
  [
    "only slow_down and trap actions that took effect count as applied; watch is counted apart",
    [
      opened,
      ...["w1", "w2", "w3"].map((id, i) =>
        ev(2 + i, "action_recorded", { kind: "watch", target: "v-1" }, { actionId: id }),
      ),
      ev(5, "action_done", { kind: "slow_down", target: "v-1", status: "done" }, { actionId: "s" }),
      ev(
        6,
        "action_starting",
        { kind: "trap", target: "v-2", expires_at_ms: T0 + 9e5 },
        { actionId: "t" },
      ),
      // No kind on the event: the kind of the action it finishes.
      ev(7, "action_reconciled", { target: "v-2", status: "done" }, { actionId: "t" }),
      ev(
        8,
        "action_done",
        { kind: "request_fix", target: "/login", status: "done" },
        { actionId: "f" },
      ),
      ev(
        9,
        "action_starting",
        { kind: "slow_down", target: "v-3", expires_at_ms: T0 + 9e5 },
        { actionId: "n" },
      ),
      ev(10, "action_failed", { kind: "slow_down", target: "v-3", error: "x" }, { actionId: "n" }),
    ],
    (s) => {
      expect(s.counters).toMatchObject({ actionsApplied: 2, watchDecisions: 3, actionsFailed: 1 });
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
    "process_stopped_detected with nothing unfinished shows the stop at the event's time",
    [
      ev(
        4,
        "process_stopped_detected",
        { incident_id: null, step: null, step_index: null, total_steps: null, previous_pid: 102 },
        { incidentId: null },
      ),
    ],
    (s) => {
      expect(s.crash).toEqual({
        phase: "stopped",
        step: null,
        stepIndex: null,
        totalSteps: null,
        incidentId: null,
        stoppedAtMs: T0 + 4000,
        resumedAtMs: null,
      });
      expect(s.activity.at(-1)?.text).toBe(
        "Night Watch found it had stopped without a clean shutdown",
      );
    },
  ],
  [
    "one startup with two unfinished workflows counts one crash; a fix's output step is the PR",
    [
      opened,
      ev(
        2,
        "process_stopped_detected",
        { incident_id: 1, workflow: "incident", step: "decide", step_index: 2, total_steps: 4 },
        { atMs: T0 + 9000 },
      ),
      ev(
        3,
        "process_stopped_detected",
        { incident_id: 1, workflow: "fix", step: "output", step_index: 6, total_steps: 6 },
        { atMs: T0 + 9000 },
      ),
      ev(4, "incident_resumed", {
        incident_id: 1,
        workflow: "fix",
        step: "output",
        step_index: 6,
        total_steps: 6,
        journal_run_id: "nw-fix-1-run-1",
      }),
    ],
    (s) => {
      expect(s.counters).toMatchObject({ crashes: 1, resumes: 1 });
      expect(incident(s).nodes.pr).toBe("active");
      expect(s.activity.map((a) => a.text)).toContain(
        "Night Watch found it had stopped without a clean shutdown at step output of fix for incident 1",
      );
      expect(s.activity.at(-1)?.text).toBe("Fix for incident 1 picked up again from step output");
    },
  ],
  [
    "crash bookkeeping: clean stop, cut-off step, refused checkpoint",
    [
      opened,
      ev(
        2,
        "process_stopped",
        { pid: 101, owner: "fixture:101", clean: true },
        { incidentId: null },
      ),
      ev(3, "workflow_step_indeterminate", {
        workflow: "incident",
        step: "respond",
        reconciled: 1,
        old_journal_run_id: "nw-incident-1-run-1",
        new_journal_run_id: "nw-incident-1-run-1-rabc",
      }),
      ev(4, "workflow_resume_refused", {
        workflow: "fix",
        reason: "graph_changed",
        checkpoint_id: "c1",
        step: "judge",
      }),
    ],
    (s) => {
      expect(s.crash).toBeNull();
      expect(s.activity.slice(-3).map((a) => a.text)).toEqual([
        "Night Watch stopped cleanly (pid 101)",
        "The respond step of incident 1 was cut off mid-call; its records were checked and it runs again safely",
        "The saved checkpoint of fix for incident 1 no longer fits its workflow; starting it over safely",
      ]);
    },
  ],
  [
    "responder bookkeeping: superseded, skipped, unreachable, shop restart and resumed decisions",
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
        "action_superseded",
        { kind: "slow_down", target: "v-1", status: "superseded" },
        { actionId: "b" },
      ),
      ev(
        4,
        "action_skipped",
        { kind: "slow_down", target: "v-2", expires_at_ms: null, reason: "shared address" },
        { actionId: "c" },
      ),
      ev(
        5,
        "action_unreachable",
        { kind: "slow_down", target: "v-3", error: "connect ECONNREFUSED 192.0.2.10:3100" },
        { actionId: "d" },
      ),
      ev(
        6,
        "shop_restarted",
        { boot_id: "b2", previous_boot_id: "b1", limits_lost: 2 },
        { incidentId: null },
      ),
      ev(7, "action_reapplied", { kind: "slow_down", target: "v-3" }, { actionId: "d" }),
      ev(8, "action_reapply_failed", { error: "shop answered 400: bad" }, { actionId: "e" }),
      ev(9, "decision_resumed", { decision_id: 1 }),
    ],
    (s) => {
      expect(s.limits).toEqual({});
      expect(incident(s).nodes.responder).toBe("active");
      expect(s.activity.slice(-7).map((a) => a.text)).toEqual([
        "Limit replaced by a newer one: slow down on v-1",
        "Responder skipped: slow down on v-2 (shared address)",
        "Responder cannot reach the shop to slow down on v-3, retrying: connect ECONNREFUSED 192.0.2.x:3100",
        "The demo shop restarted; 2 limit(s) it had lost are being applied again",
        "Limit applied again after the shop restarted: slow down on v-3",
        "A limit could not be applied again after the shop restarted: shop answered 400: bad",
        "Carrying out the decision on incident 1 recorded before the stop",
      ]);
    },
  ],
  [
    "action_reconciled superseded removes the limit",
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
        { kind: "slow_down", target: "v-1", status: "superseded" },
        { actionId: "b" },
      ),
    ],
    (s) => {
      expect(s.limits).toEqual({});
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
    "decoy keys: issued, rotated after use, pushed or not; counts never show a key",
    [
      ev(
        1,
        "decoy_key_rotated",
        { key_id: "aaaaaaaaaaaa", retired_key_id: null, reason: "issued", value: "sk-fake" },
        { incidentId: null, actionId: "nw-decoy-issue" },
      ),
      ev(2, "decoy_key_pushed", { key_id: "aaaaaaaaaaaa" }, { incidentId: null }),
      ev(
        3,
        "decoy_key_rotated",
        {
          key_id: "bbbbbbbbbbbb",
          retired_key_id: "aaaaaaaaaaaa",
          reason: "the fake decoy key was used",
        },
        { incidentId: 3, actionId: "nw-decoy-3" },
      ),
      ev(
        4,
        "decoy_key_push_failed",
        { key_id: "bbbbbbbbbbbb", error: "connection refused" },
        { incidentId: 3, actionId: "nw-decoy-3" },
      ),
      ev(
        5,
        "decoy_hit",
        { visitor: "v-9", path: "/.env", hits: 3, key_uses: 0 },
        { incidentId: null },
      ),
    ],
    (s) => {
      expect(s.counters).toMatchObject({ decoyKeyRotations: 2, decoyHits: 3, decoyKeyUses: 0 });
      expect(JSON.stringify(s)).not.toContain("sk-fake");
      expect(s.activity.map((a) => a.text)).toEqual([
        "Decoy key issued",
        "The shop now serves the new decoy key",
        "Decoy key rotated (the fake decoy key was used)",
        "The new decoy key could not be sent to the shop: connection refused",
        "Decoy page hit by v-9 on /.env",
      ]);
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
    "a trap's life as the agents record it counts one trap and one expiry",
    [
      ev(
        1,
        "action_starting",
        { kind: "trap", target: "v-2", expires_at_ms: T0 + 9e5 },
        { actionId: "t2" },
      ),
      ev(2, "action_done", { kind: "trap", target: "v-2", status: "done" }, { actionId: "t2" }),
      ev(3, "visitor_trapped", { visitor: "v-2", expires_at_ms: T0 + 9e5 }, { actionId: "t2" }),
      ev(
        4,
        "action_expired",
        { kind: "trap", target: "v-2", status: "expired" },
        { actionId: "t2" },
      ),
      ev(5, "trap_expired", { visitor: "v-2", reason: "expired" }, { actionId: "t2" }),
    ],
    (s) => {
      expect(s.limits).toEqual({});
      expect(s.counters).toMatchObject({ trapsSet: 1, limitsExpired: 1, actionsApplied: 1 });
      expect(s.activity.at(-1)?.text).toBe("Trap expired for v-2");
    },
  ],
  [
    "trap_expired removes the trap by visitor, says when it was replaced, and needs a target",
    [
      ev(1, "visitor_trapped", { visitor: "v-1", expires_at_ms: T0 + 9e5 }, { incidentId: null }),
      ev(2, "trap_expired", { visitor: "v-1", reason: "superseded" }, { incidentId: null }),
      ev(3, "trap_expired", {}, { incidentId: null }),
    ],
    (s) => {
      expect(s.limits).toEqual({});
      expect(s.activity.at(-1)?.text).toBe("Trap replaced for v-1");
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
    "a rejected fix's retry starts the Judge's checks over",
    [
      opened,
      ev(2, "judge_check", {
        fix_id: 1,
        check: "tests",
        passed: false,
        detail: "1 failed",
        attempt: 1,
      }),
      ev(3, "tirion_run_finished", {
        fix_id: 1,
        ok: true,
        summary: "Tirion finished attempt 2",
        attempt: 2,
        outcome: "succeeded",
        cost_usd: null,
      }),
    ],
    (s) => {
      expect(incident(s).fix?.checks).toEqual([]);
      expect(incident(s).nodes.judge).toBe("active");
      expect(s.activity.at(-1)?.text).toBe("Tirion finished the fix (attempt 2)");
    },
  ],
  [
    "Tirion stopping says why",
    [
      opened,
      ev(2, "tirion_run_finished", {
        fix_id: 1,
        ok: false,
        summary: "Tirion asked a question",
        attempt: 1,
        outcome: "asked",
        cost_usd: 0.1,
      }),
    ],
    (s) => {
      expect(incident(s).fix?.failure).toBe("Tirion asked a question");
      expect(s.activity.at(-1)?.text).toBe(
        "Tirion could not finish the fix: Tirion asked a question",
      );
    },
  ],
  [
    "a failed Judge check turns the Judge red, and a later pass replaces it",
    [
      opened,
      ev(2, "judge_check", { fix_id: 1, check: "tests", passed: false, detail: "", attempt: 1 }),
      ev(3, "judge_check", { fix_id: 1, check: "lint", passed: true, detail: "", attempt: 1 }),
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
    [
      opened,
      ev(2, "sonar_gate", { fix_id: 1, status: "failed", configured: true, detail: "gate failed" }),
    ],
    (s) => {
      expect(incident(s).fix?.sonarGate).toBe("failed");
      expect(incident(s).nodes.judge).toBe("failed");
    },
  ],
  [
    "CI failing before the SonarQube scan says so, not that the quality gate failed",
    [
      opened,
      ev(2, "sonar_gate", {
        fix_id: 1,
        status: "failed",
        configured: true,
        detail: "SonarQube quality gate: FAILURE (failed step: Run npm test)",
        ci_failed_step: "npm test",
      }),
    ],
    (s) => {
      expect(incident(s).fix?.sonarGate).toBe("failed");
      expect(incident(s).fix?.ciFailedStep).toBe("npm test");
      expect(incident(s).nodes.judge).toBe("failed");
      expect(s.activity.at(-1)?.text).toBe("CI checks failed before the SonarQube scan: npm test");
    },
  ],
  [
    "a quality gate that is not configured shows as pending and says so",
    [
      opened,
      ev(2, "sonar_gate", { fix_id: 1, status: "pending", configured: false, detail: "no check" }),
    ],
    (s) => {
      expect(incident(s).fix?.sonarGate).toBe("pending");
      expect(s.activity.at(-1)?.text).toBe("SonarQube quality gate: not configured");
    },
  ],
  [
    "pr_opened drops links that are not https, and says when the PR was already open",
    [opened, ev(2, "pr_opened", { fix_id: 1, url: "javascript:alert(1)", reused: true })],
    (s) => {
      expect(incident(s).fix?.prUrl).toBeNull();
      expect(incident(s).nodes.pr).toBe("done");
      expect(s.activity.at(-1)?.text).toBe("Pull request already open for review");
    },
  ],
  [
    "fix_failed marks the named stage red and words rejected and skipped fixes",
    [
      opened,
      ev(2, "fix_failed", { fix_id: 1, status: "failed", reason: "gate failed", stage: "sonar" }),
      ev(3, "fix_failed", {
        fix_id: 1,
        status: "rejected",
        reason: "blocks real students",
        stage: "judge",
      }),
      ev(4, "fix_failed", {
        fix_id: 1,
        status: "skipped",
        reason: "no known weak spot for other on /x",
      }),
      ev(5, "fix_failed", {}),
    ],
    (s) => {
      expect(incident(s).nodes.judge).toBe("failed");
      expect(incident(s).nodes.fixer).toBe("failed");
      expect(incident(s).fix?.failure).toBe("the fix failed");
      expect(s.counters.fixesFailed).toBe(4);
      expect(s.activity.slice(-4).map((a) => a.text)).toEqual([
        "Fix failed: gate failed",
        "Fix rejected: blocks real students",
        "Fix skipped: no known weak spot for other on /x",
        "Fix failed",
      ]);
    },
  ],
  [
    "audit-trail kinds go to other activity",
    [
      ev(1, "fix_queued", { fix_id: 1, branch: "night-watch/fix-incident-1", weakness: "x" }),
      ev(2, "report_delivery_starting", { night_id: "2026-12-17", channel: "discord" }),
    ],
    (s) => {
      expect(s.other.map((o) => o.type)).toEqual(["fix_queued", "report_delivery_starting"]);
      expect(s.activity).toEqual([]);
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

  it("knows every kind the agents emit, and only those", () => {
    // The one list of event kinds, read as text so the dashboard does not build the agents' code.
    const source = readFileSync(
      new URL("../../../agents/src/db/events.ts", import.meta.url),
      "utf8",
    );
    const list = /EVENT_TYPES = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? "";
    const emitted = [...list.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(emitted.length).toBeGreaterThan(40);
    const known = [...Object.keys(EVENT_MAP), ...AUDIT_KINDS];
    expect(new Set(known).size).toBe(known.length);
    expect([...known].sort()).toEqual([...emitted].sort());
  });

  it("names the agents file that appends each kind", () => {
    for (const [kind, spec] of Object.entries(EVENT_MAP)) {
      const path = spec.source.split(" ")[0] ?? "";
      const source = readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
      expect(source, `${kind} in ${path}`).toContain(kind);
    }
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
