/**
 * Fake events for tests. Addresses are documentation ranges (RFC 5737), never real ones. Payloads
 * are the ones the agents write (each kind's `source` in state/event-map.ts appends it); the
 * fields marked "API" are the ones the read-only API adds (server/enrich.ts).
 */
import type { WireEvent } from "../state/types.js";

export const T0 = Date.UTC(2026, 11, 17, 23, 0, 0);

export function ev(
  id: number,
  type: string,
  data: Record<string, unknown> = {},
  options: { incidentId?: number | null; actionId?: string | null; atMs?: number } = {},
): WireEvent {
  return {
    id,
    type,
    incidentId: options.incidentId === undefined ? 1 : options.incidentId,
    actionId: options.actionId ?? null,
    data,
    createdAtMs: options.atMs ?? T0 + id * 1000,
  };
}

const started = (pid: number, unfinished: number) => ({
  pid,
  host: "fixture",
  owner: `fixture:${String(pid)}`,
  unfinished,
  unfinished_fixes: 0,
});

/**
 * One night: an attack slowed down, a crash and resume in the middle of the respond step, a fix
 * with checks, a pull request and its quality gate, a trapped scanner, a report.
 */
export function nightStory(): WireEvent[] {
  return [
    ev(1, "process_started", started(101, 0), { incidentId: null }),
    ev(2, "incident_opened", {
      triggers: ["failed_logins", "high_rate"],
      subject_kind: "address",
      // API:
      subject: "203.0.113.101",
      address: "203.0.113.101",
      first_seen_ms: T0,
    }),
    ev(3, "model_call", { agent: "analyst", units: 2 }),
    ev(4, "model_call", { agent: "commander", units: 2 }),
    ev(5, "decision_recorded", {
      decision_id: 1,
      verdict: "attack",
      final_action: "slow_down",
      policy_rules: ["shared_browsing_never_trapped"],
      targets: 1,
      // API:
      confidence: 0.92,
      attack_type: "password_guessing",
      evidence: "212 failed logins from 203.0.113.101 in 10 seconds",
      analysis_source: "model",
      proposed_action: "trap",
      proposed_duration_seconds: 3600,
      proposal_source: "model",
      final_duration_seconds: 900,
      reason: "slow the password guessing down",
      notes: "",
    }),
    ev(
      6,
      "action_starting",
      { kind: "slow_down", target: "v-7", expires_at_ms: T0 + 900_000 },
      { actionId: "a-1" },
    ),
    ev(7, "process_started", started(102, 1), { incidentId: null }),
    ev(8, "process_stopped_detected", {
      incident_id: 1,
      workflow: "incident",
      step: "respond",
      step_index: 3,
      total_steps: 4,
      previous_pid: 101,
    }),
    ev(9, "incident_resumed", {
      incident_id: 1,
      workflow: "incident",
      step: "respond",
      step_index: 3,
      total_steps: 4,
      journal_run_id: "nw-incident-1-run-1",
    }),
    ev(
      10,
      "action_done",
      { kind: "slow_down", target: "v-7", status: "done" },
      { actionId: "a-1" },
    ),
    ev(11, "incident_status", { status: "acted", reason: "1 limit(s) applied" }),
    ev(
      12,
      "action_starting",
      { kind: "trap", target: "v-42", expires_at_ms: T0 + 600_000 },
      { incidentId: 2, actionId: "t-1" },
    ),
    ev(
      13,
      "action_done",
      { kind: "trap", target: "v-42", status: "done" },
      { incidentId: 2, actionId: "t-1" },
    ),
    ev(
      14,
      "visitor_trapped",
      { visitor: "v-42", expires_at_ms: T0 + 600_000 },
      { incidentId: 2, actionId: "t-1" },
    ),
    ev(15, "fix_requested", {
      decision_id: 1,
      weakness: "password_guessing",
      endpoint: "/auth/login",
    }),
    ev(16, "fix_started", {
      fix_id: 1,
      branch: "night-watch/fix-incident-1",
      run_id: "nw-incident-1",
      vortex: "active",
    }),
    ev(17, "tirion_run_finished", {
      fix_id: 1,
      ok: true,
      summary: "Tirion finished attempt 1",
      attempt: 1,
      outcome: "succeeded",
      cost_usd: 0.42,
    }),
    ev(18, "judge_check", { fix_id: 1, check: "tests", passed: true, detail: "", attempt: 1 }),
    ev(19, "judge_check", {
      fix_id: 1,
      check: "lint",
      passed: true,
      detail: "0 problems",
      attempt: 1,
    }),
    ev(20, "pr_opened", {
      fix_id: 1,
      url: "https://github.example/pr/7",
      number: 7,
      branch: "night-watch/fix-incident-1",
      reused: false,
    }),
    ev(21, "sonar_gate", {
      fix_id: 1,
      status: "passed",
      configured: true,
      detail: "SonarCloud Code Analysis: success https://sonarcloud.example/gate",
      url: "https://sonarcloud.example/gate",
    }),
    ev(
      22,
      "decoy_hit",
      { visitor: "v-42", path: "/admin/backup", key_id: "k1", hits: 1, key_uses: 1 },
      { incidentId: null },
    ),
    ev(23, "brand_new_kind", { foo: "198.51.100.7" }, { incidentId: null }),
    ev(
      24,
      "report_written",
      {
        night_id: "2026-12-17",
        path: "runs/2026-12-17/morning-report.md",
        writer: "template",
        report_sha256: "0".repeat(64),
        blocked_requests: 400,
        trapped_requests: 12,
        compute_seconds_saved: 2,
        megabytes_saved: 0.4,
      },
      { incidentId: null },
    ),
    ev(
      25,
      "report_delivered",
      { night_id: "2026-12-17", channel: "discord", ok: true, detail: "204" },
      { incidentId: null },
    ),
  ];
}

/**
 * A summary.json as the Reporter writes it (`buildNightSummary` over the agents' report fixture
 * night, agents/src/testing/report-fixture.ts, timeline shortened to one row).
 */
export function morningSummary(): Record<string, unknown> {
  return {
    night_id: "2026-12-17",
    window: { start: "2026-12-17T12:00:00.000Z", end: "2026-12-18T12:00:00.000Z" },
    generated_at: "2026-12-18T08:00:00.000Z",
    headline_facts: { attacks_stopped: 3, rushes_let_through: 1, needs_you: 2, mistakes: 2 },
    totals: {
      incidents: 6,
      decisions: 7,
      by_verdict: { attack: 4, real_rush: 1, unclear: 1, undecided: 0 },
      by_action: { watch: 2, slow_down: 2, trap: 1, request_fix: 1, escalate: 0 },
      limits_applied: 5,
      actions_failed: 1,
    },
    timeline: [
      {
        incident_id: 2,
        time: "02:20",
        subject: "203.0.113.x",
        subject_kind: "address",
        verdict: "real_rush",
        attack_type: null,
        action: "watch",
        result: "watched, nobody limited",
        top_path: "/shops",
      },
    ],
    mistakes: {
      basis: "self",
      items: [
        {
          kind: "unclear",
          incident_id: 5,
          text: "I couldn't tell whether incident #5 was an attack or a rush.",
        },
        {
          kind: "fix_failed",
          incident_id: 6,
          text: "Tirion's fix for incident #6 didn't make it (rejected): blocks real students.",
        },
      ],
    },
    cost_saved: {
      estimate: true,
      blocked_requests: 400,
      trapped_requests: 0,
      compute_seconds: 2,
      megabytes: 0.4,
      method:
        "blocked and trapped requests × the measured average time and bytes per request on the path each visitor was hitting",
    },
    needs_you: [
      {
        kind: "pull_request",
        incident_id: 4,
        text: "Approve or close the pull request for incident #4.",
        link: "https://github.com/example/night-watch/pull/7",
      },
      {
        kind: "key_change",
        incident_id: 3,
        text: "The new decoy key (bbbbbbbbbbbb) never reached the demo shop: connection refused.",
        link: null,
      },
    ],
    crash_resume: [
      {
        time: "02:30",
        text: "Night Watch stopped without a clean shutdown around 02:21; started again at 02:30.",
      },
      { time: "02:30", text: "Picked up incident #2 again from step 3 of 4 (respond)." },
    ],
    costs: {
      model_calls: 2,
      model_calls_by_agent: { analyst: 2 },
      rule_based_answers: 1,
      tirion_runs: 3,
      tirion_cost_usd: 1.75,
    },
    fixes: [
      {
        incident_id: 4,
        status: "pr_open",
        pull_request: "https://github.com/example/night-watch/pull/7",
      },
      { incident_id: 6, status: "rejected", pull_request: null },
    ],
    decoy_keys: { total: 2, retired: 1, active: 1 },
    trap: { trapped_visitors: 1, trap_events: 1, logged_tries: 0, previews: [] },
    truth: { available: false, waves: 0 },
  };
}
