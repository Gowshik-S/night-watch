import { describe, expect, it } from "vitest";
import { T0, ev, nightStory } from "../testing/fixtures.js";
import { newIncident } from "./ops.js";
import { replay } from "./reducer.js";
import {
  activeLimits,
  crashBanner,
  currentFix,
  currentIncident,
  formatConfidence,
  formatCountdown,
  needsYou,
  pipelineStatuses,
  policyOverride,
  waveLabel,
  waveSpans,
  waveTime,
} from "./selectors.js";
import { summarize } from "./summary.js";
import { applyTraffic } from "./traffic.js";
import type { IncidentView } from "./types.js";

const story = replay(nightStory());

describe("limits", () => {
  it("counts down and drops each limit the moment it expires", () => {
    expect(activeLimits(story, T0).map((l) => l.key)).toEqual(["t-1", "a-1"]);
    expect(activeLimits(story, T0 + 600_000).map((l) => l.key)).toEqual(["a-1"]);
    expect(activeLimits(story, T0 + 900_000)).toEqual([]);
  });

  it.each([
    [0, "0:00"],
    [-5000, "0:00"],
    [1, "0:01"],
    [61_000, "1:01"],
    [3_600_000, "1:00:00"],
    [3_725_500, "1:02:06"],
  ])("formats %i ms as %s", (ms, text) => {
    expect(formatCountdown(ms)).toBe(text);
  });
});

describe("incident views", () => {
  it("formats confidence", () => {
    expect(formatConfidence(null)).toBe("-");
    expect(formatConfidence(0.916)).toBe("92%");
  });

  it("finds the current incident and fix", () => {
    expect(currentIncident(story)?.id).toBe(1);
    expect(currentFix(story)?.status).toBe("pr_opened");
    const empty = replay([]);
    expect(currentIncident(empty)).toBeNull();
    expect(currentFix(empty)).toBeNull();
    expect(pipelineStatuses(empty).sentinel).toBe("idle");
    expect(pipelineStatuses(story).reporter).toBe("done");
  });

  it("explains a policy override", () => {
    const base = newIncident(1, T0);
    expect(policyOverride(base)).toBeNull();
    expect(policyOverride(currentIncident(story) ?? base)).toBe(
      "Commander proposed trap; policy changed it to slow down (shared_browsing_never_trapped)",
    );
    expect(policyOverride({ ...base, policyRules: ["cap"] })).toBe("Policy rules applied (cap)");
    expect(policyOverride({ ...base, proposedAction: "watch", finalAction: "watch" })).toBeNull();
  });
});

describe("crash banner", () => {
  it("says where it stopped, then where it picked up", () => {
    const stopped = replay(nightStory().slice(0, 8));
    expect(crashBanner(stopped)).toEqual({
      tone: "stopped",
      title: "Stopped at step 3 (respond)",
      detail: "Incident 1",
    });
    expect(crashBanner(story)).toEqual({
      tone: "resumed",
      title: "Picked up again from step 3 (respond) of 4",
      detail: "Incident 1",
    });
    expect(crashBanner(replay([]))).toBeNull();
  });

  it("copes with missing step details", () => {
    const bare = replay([ev(1, "process_stopped_detected", {}, { incidentId: null })]);
    expect(crashBanner(bare)).toEqual({
      tone: "stopped",
      title: "Stopped without a clean shutdown",
      detail: null,
    });
    const indexOnly = replay([
      ev(1, "process_stopped_detected", { step_index: 2 }, { incidentId: null }),
    ]);
    expect(crashBanner(indexOnly)?.title).toBe("Stopped at step 2");
    const numbered = replay([ev(1, "incident_resumed", { step_index: 2 }, { incidentId: null })]);
    expect(crashBanner(numbered)?.title).toBe("Picked up again from step 2");
  });
});

describe("waves", () => {
  const base: IncidentView = newIncident(1, T0);

  it.each([
    [{ verdict: "real_rush" }, "rush"],
    [{ verdict: "attack", attackType: "scan" }, "scanner"],
    [{ verdict: "attack", attackType: "flood" }, "flood"],
    [{ verdict: "attack", attackType: "password_guessing" }, "password guessing"],
    [{ verdict: "attack", attackType: null }, "attack"],
    [{ verdict: "unclear" }, "unclear"],
    [{ triggers: ["failed_logins"] }, "password guessing?"],
    [{ triggers: ["decoy_hits"] }, "scanner?"],
    [{ triggers: ["many_errors"] }, "scanner?"],
    [{ triggers: ["high_rate"] }, "busy?"],
  ] as const)("labels %o as %s", (change, label) => {
    expect(waveLabel({ ...base, ...change })).toBe(label);
  });

  it("merges overlapping incidents with the same label into one wave", () => {
    const state = replay([
      ev(1, "incident_opened", { triggers: ["high_rate"], first_seen_ms: T0 }, { incidentId: 1 }),
      ev(2, "incident_opened", { triggers: ["high_rate"] }, { incidentId: 2 }),
      ev(30, "incident_opened", { triggers: ["failed_logins"] }, { incidentId: 3 }),
      ev(40, "incident_closed", { last_seen_ms: T0 + 40_000 }, { incidentId: 1 }),
    ]);
    expect(waveSpans(state)).toEqual([
      { fromMs: T0, toMs: T0 + 40_000, label: "busy?" },
      { fromMs: T0 + 30_000, toMs: T0 + 31_000, label: "password guessing?" },
    ]);
  });

  it("puts each wave where its traffic is on the chart, not where the agents decided", () => {
    // A known timeline, in log time. Flood: 40 req/s from 00:10 to 00:40, then slowed down.
    // Rush: 8 req/s from 01:30 to 02:00. Sentinel's window is 10 s.
    const second = (s: number) => T0 + s * 1000;
    const rows = [
      ...Array.from({ length: 31 }, (_, i) => ({
        id: i + 1,
        windowStartMs: second(10 + i),
        windowMs: 1000,
        requests: i < 15 ? 40 : 2,
        limited: i < 15 ? 0 : 38,
      })),
      ...Array.from({ length: 31 }, (_, i) => ({
        id: 100 + i,
        windowStartMs: second(90 + i),
        windowMs: 1000,
        requests: 8,
        limited: 0,
      })),
    ];
    const at = (s: number) => ({ atMs: second(s) });
    let state = replay([
      // Sentinel: the flood's window [00:10, 00:19] crosses the threshold at 00:19.999.
      ev(
        1,
        "incident_opened",
        { triggers: ["high_rate"], first_seen_ms: second(19) + 999, window_seconds: 10 },
        { incidentId: 1, ...at(21) },
      ),
      // The agents decide a while later; that time must not move the wave.
      ev(
        2,
        "decision_recorded",
        { verdict: "attack", attack_type: "flood", final_action: "slow_down" },
        { incidentId: 1, ...at(30) },
      ),
      ev(3, "incident_updated", { last_seen_ms: second(30) + 999 }, { incidentId: 1, ...at(32) }),
      ev(
        4,
        "incident_opened",
        { triggers: ["high_rate"], first_seen_ms: second(99) + 999, window_seconds: 10 },
        { incidentId: 2, ...at(101) },
      ),
      ev(
        5,
        "decision_recorded",
        { verdict: "real_rush", final_action: "watch" },
        { incidentId: 2, ...at(112) },
      ),
      ev(6, "incident_updated", { last_seen_ms: second(120) + 400 }, { incidentId: 2, ...at(122) }),
      // Closed after the quiet timeout: long after the traffic stopped.
      ev(7, "incident_closed", { last_seen_ms: second(40) + 999 }, { incidentId: 1, ...at(170) }),
      ev(8, "incident_closed", { last_seen_ms: second(120) + 400 }, { incidentId: 2, ...at(240) }),
    ]);
    state = applyTraffic(state, rows);
    const waves = waveSpans(state);
    expect(waves).toEqual([
      { fromMs: second(10), toMs: second(40), label: "flood" },
      { fromMs: second(90), toMs: second(120), label: "rush" },
    ]);
    // Same time base and bucket as the series: each wave starts and ends on a traffic point, the
    // first and last second of its traffic (served or refused).
    const points = new Map(state.traffic.map((p) => [p.atMs, p.requests + p.limited]));
    for (const wave of waves) {
      expect(points.get(wave.fromMs)).toBeGreaterThan(0);
      expect(points.get(wave.toMs)).toBeGreaterThan(0);
      expect(points.has(wave.fromMs - 1000)).toBe(false);
      expect(points.has(wave.toMs + 1000)).toBe(false);
    }
  });

  it("places a wave without Sentinel's window or last-seen time on its first-seen second", () => {
    const seen = { ...base, firstSeenMs: T0 + 5_500 };
    expect(waveTime(seen)).toEqual({ fromMs: T0 + 5_000, toMs: T0 + 6_000 });
    expect(waveTime({ ...seen, windowMs: 3000, lastSeenMs: T0 + 9_100 })).toEqual({
      fromMs: T0 + 3_000,
      toMs: T0 + 9_000,
    });
    // Without Sentinel's times (an incident known only from later events): the event times.
    expect(waveTime({ ...base, lastEventMs: T0 + 8_000 })).toEqual({
      fromMs: T0,
      toMs: T0 + 8_000,
    });
  });
});

describe("needs you and the summary", () => {
  it("lists what a person must look at", () => {
    const state = replay([
      ev(1, "incident_status", { status: "escalated" }, { incidentId: 1 }),
      ev(2, "action_failed", { kind: "trap" }, { incidentId: 2 }),
      ev(3, "fix_failed", {}, { incidentId: 3 }),
      ev(4, "process_stopped_detected", {}, { incidentId: null }),
      ev(5, "report_delivered", { ok: false }, { incidentId: null }),
    ]);
    expect(needsYou(state)).toEqual([
      "Incident 1 was escalated to you",
      "Incident 2: an action failed",
      "Incident 3: fix failed (the fix failed)",
      "Night Watch stopped and has not resumed yet",
      "The morning report was not delivered",
    ]);
    expect(needsYou(story)).toEqual(["Incident 1: pull request waiting for your review"]);
  });

  it("summarizes the night", () => {
    const rush = replay([
      ...nightStory(),
      ev(
        30,
        "decision_recorded",
        { verdict: "real_rush", final_action: "watch" },
        { incidentId: 5 },
      ),
      ev(31, "decision_recorded", { verdict: "unclear" }, { incidentId: 6 }),
      ev(32, "incident_opened", {}, { incidentId: 7 }),
      ev(33, "decision_recorded", { verdict: "attack" }, { incidentId: 8 }),
    ]);
    const summary = summarize(rush, "2026-12-17");
    expect(summary).toMatchObject({
      nightId: "2026-12-17",
      // Undecided: incident 7, and incident 2, known only from its trap action's events.
      verdicts: { attack: 2, real_rush: 1, unclear: 1, undecided: 2 },
      attackTypes: { password_guessing: 1, other: 1 },
      rushesLetThrough: 1,
      fixes: [
        {
          incidentId: 1,
          status: "pr_opened",
          weakness: "password_guessing",
          prUrl: "https://github.example/pr/7",
          checksPassed: 2,
          checksTotal: 2,
        },
      ],
      report: { writer: "template", savings: { blockedRequests: 400, trappedRequests: 12 } },
    });
    expect(summary.counters.incidents).toBe(2);
  });
});
