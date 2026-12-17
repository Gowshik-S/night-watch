/** Fake events for tests. Addresses are documentation ranges (RFC 5737), never real ones. */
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

/** One night: an attack slowed down, a crash and resume, a fix with checks and a PR, a report. */
export function nightStory(): WireEvent[] {
  return [
    ev(1, "process_started", { version: "0.1.0" }, { incidentId: null }),
    ev(2, "incident_opened", {
      triggers: ["failed_logins", "high_rate"],
      subject_kind: "address",
      subject: "203.0.113.101",
      first_seen_ms: T0,
    }),
    ev(3, "model_call", { agent: "analyst", units: 2 }),
    ev(4, "model_call", { agent: "commander", units: 2 }),
    ev(5, "decision_recorded", {
      decision_id: 1,
      verdict: "attack",
      confidence: 0.92,
      attack_type: "password_guessing",
      evidence: "212 failed logins from 203.0.113.101 in 10 seconds",
      proposed_action: "trap",
      final_action: "slow_down",
      final_duration_seconds: 900,
      policy_rules: ["trap_needs_two_signals"],
      reason: "policy: slow down first",
      notes: "",
    }),
    ev(
      6,
      "action_starting",
      { kind: "slow_down", target: "203.0.113.101", expires_at_ms: T0 + 900_000 },
      { actionId: "a-1" },
    ),
    ev(7, "process_stopped_detected", { step: "respond", step_index: 3, total_steps: 4 }),
    ev(8, "process_started", {}, { incidentId: null }),
    ev(9, "incident_resumed", { step: "respond", step_index: 3, total_steps: 4 }),
    ev(
      10,
      "action_done",
      { kind: "slow_down", target: "203.0.113.101", status: "done" },
      { actionId: "a-1" },
    ),
    ev(11, "incident_status", { status: "acted", reason: "slowed down" }),
    ev(12, "fix_requested", {
      decision_id: 1,
      weakness: "no login rate limit",
      endpoint: "/auth/login",
    }),
    ev(13, "fix_started", { branch: "fix/incident-1" }),
    ev(14, "tirion_run_finished", { ok: true, summary: "added a login limit" }),
    ev(15, "judge_check", { check: "tests pass", passed: true }),
    ev(16, "judge_check", { check: "lint clean", passed: true, detail: "0 problems" }),
    ev(17, "sonar_gate", { status: "passed", url: "https://sonarcloud.example/gate" }),
    ev(18, "pr_opened", {
      url: "https://github.example/pr/7",
      number: 7,
      branch: "fix/incident-1",
    }),
    ev(19, "visitor_trapped", { visitor: "v-42", expires_at_ms: T0 + 600_000 }, { incidentId: 2 }),
    ev(20, "decoy_hit", { visitor: "v-42", key_id: "k1" }, { incidentId: 2 }),
    ev(21, "brand_new_kind", { foo: "198.51.100.7" }, { incidentId: null }),
    ev(
      22,
      "report_written",
      { night_id: "2026-12-17", cost_saved_usd: 12.5 },
      { incidentId: null },
    ),
    ev(23, "report_delivered", { channel: "webhook", ok: true }, { incidentId: null }),
  ];
}
