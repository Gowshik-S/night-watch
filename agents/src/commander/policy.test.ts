import type { Analysis, CommanderAction, Proposal } from "@night-watch/shared";
import { describe, expect, it } from "vitest";
import { signals, testThresholds } from "../testing/support.js";
import {
  applyPolicy,
  isSharedBrowsing,
  weaknessFor,
  type PolicyIncident,
  type PolicyRule,
} from "./policy.js";

const policy = testThresholds({
  policy: {
    minDurationSeconds: 60,
    maxDurationSeconds: 3_600,
    sharedMaxSlowSeconds: 120,
    minConfidenceToBlock: 0.7,
  },
}).policy;

const visitor: PolicyIncident = { subjectKind: "visitor", signals: signals() };
const scanner: PolicyIncident = {
  subjectKind: "visitor",
  signals: signals({ decoy_hits: 3, top_path: "/.env" }),
};
const campus: PolicyIncident = {
  subjectKind: "address",
  signals: signals({
    visitors: 30,
    journey_visitors: 27,
    browse_share: 0.9,
    user_agent: "browser",
    top_visitor_share: 0.05,
  }),
};
const campusScan: PolicyIncident = {
  subjectKind: "address",
  signals: { ...campus.signals, decoy_hits: 1 },
};
const botnet: PolicyIncident = {
  subjectKind: "address",
  signals: signals({ visitors: 30, browse_share: 0.1 }),
};
const login: PolicyIncident = {
  subjectKind: "visitor",
  signals: signals({ top_path: "/auth/login", failed_logins: 40 }),
};

const attack = (attack_type: Analysis["attack_type"], confidence = 0.9): Analysis => ({
  verdict: "attack",
  confidence,
  attack_type,
  evidence: "numbers",
});
const unclear: Analysis = {
  verdict: "unclear",
  confidence: 0.95,
  attack_type: null,
  evidence: "numbers",
};
const rush: Analysis = {
  verdict: "real_rush",
  confidence: 0.9,
  attack_type: null,
  evidence: "numbers",
};
const propose = (action: CommanderAction, duration_seconds = 600): Proposal => ({
  action,
  duration_seconds,
  reason: "Because.",
});

interface Case {
  readonly name: string;
  readonly incident: PolicyIncident;
  readonly analysis: Analysis;
  readonly proposal: Proposal;
  readonly action: CommanderAction;
  readonly duration: number;
  readonly rules: PolicyRule[];
}

const cases: Case[] = [
  {
    name: "a confident flood verdict keeps its slow_down",
    incident: visitor,
    analysis: attack("flood"),
    proposal: propose("slow_down"),
    action: "slow_down",
    duration: 600,
    rules: [],
  },
  {
    name: "unclear never slows anyone",
    incident: visitor,
    analysis: unclear,
    proposal: propose("slow_down"),
    action: "watch",
    duration: 0,
    rules: ["unclear_never_blocks"],
  },
  {
    name: "unclear never traps without a decoy hit",
    incident: visitor,
    analysis: unclear,
    proposal: propose("trap"),
    action: "watch",
    duration: 0,
    rules: ["unclear_never_blocks"],
  },
  {
    name: "unclear turns a fix request into escalate",
    incident: login,
    analysis: unclear,
    proposal: propose("request_fix", 0),
    action: "escalate",
    duration: 0,
    rules: ["unclear_never_blocks"],
  },
  {
    name: "unclear may escalate",
    incident: visitor,
    analysis: unclear,
    proposal: propose("escalate", 0),
    action: "escalate",
    duration: 0,
    rules: [],
  },
  {
    name: "unclear may watch",
    incident: visitor,
    analysis: unclear,
    proposal: propose("watch", 0),
    action: "watch",
    duration: 0,
    rules: [],
  },
  {
    name: "low confidence never blocks",
    incident: visitor,
    analysis: attack("flood", 0.5),
    proposal: propose("slow_down"),
    action: "watch",
    duration: 0,
    rules: ["low_confidence_never_blocks"],
  },
  {
    name: "a real rush is never blocked",
    incident: campus,
    analysis: rush,
    proposal: propose("slow_down"),
    action: "watch",
    duration: 0,
    rules: ["real_rush_never_blocks"],
  },
  {
    name: "a decoy hit allows a trap",
    incident: scanner,
    analysis: attack("scan"),
    proposal: propose("trap"),
    action: "trap",
    duration: 600,
    rules: ["decoy_allows_trap"],
  },
  {
    name: "a decoy hit allows a trap even when unclear",
    incident: scanner,
    analysis: unclear,
    proposal: propose("trap"),
    action: "trap",
    duration: 600,
    rules: ["decoy_allows_trap"],
  },
  {
    name: "a decoy hit allows a trap even at low confidence",
    incident: scanner,
    analysis: attack("scan", 0.3),
    proposal: propose("trap"),
    action: "trap",
    duration: 600,
    rules: ["decoy_allows_trap"],
  },
  {
    name: "a shared browsing address is never trapped, only briefly slowed",
    incident: campus,
    analysis: attack("flood"),
    proposal: propose("trap"),
    action: "slow_down",
    duration: 120,
    rules: ["shared_browsing_never_trapped", "shared_browsing_brief_slow"],
  },
  {
    name: "a shared browsing address is not trapped even with a decoy hit",
    incident: campusScan,
    analysis: attack("scan"),
    proposal: propose("trap"),
    action: "slow_down",
    duration: 120,
    rules: ["shared_browsing_never_trapped", "shared_browsing_brief_slow"],
  },
  {
    name: "a shared browsing address is only briefly slowed",
    incident: campus,
    analysis: attack("flood"),
    proposal: propose("slow_down", 3_000),
    action: "slow_down",
    duration: 120,
    rules: ["shared_browsing_brief_slow"],
  },
  {
    name: "an address that is not browsing can be slowed for longer",
    incident: botnet,
    analysis: attack("flood"),
    proposal: propose("slow_down", 900),
    action: "slow_down",
    duration: 900,
    rules: [],
  },
  {
    name: "a short duration is raised to the minimum",
    incident: visitor,
    analysis: attack("flood"),
    proposal: propose("slow_down", 5),
    action: "slow_down",
    duration: 60,
    rules: ["duration_clamped"],
  },
  {
    name: "a long duration is cut to the maximum",
    incident: visitor,
    analysis: attack("flood"),
    proposal: propose("slow_down", 86_400),
    action: "slow_down",
    duration: 3_600,
    rules: ["duration_clamped"],
  },
  {
    name: "watch and escalate carry no duration",
    incident: visitor,
    analysis: attack("flood"),
    proposal: propose("watch", 300),
    action: "watch",
    duration: 0,
    rules: [],
  },
  {
    name: "password guessing is a real weakness",
    incident: login,
    analysis: attack("password_guessing"),
    proposal: propose("request_fix", 0),
    action: "request_fix",
    duration: 0,
    rules: [],
  },
  {
    name: "a flood on an endpoint without its own limit is a real weakness",
    incident: visitor,
    analysis: attack("flood"),
    proposal: propose("request_fix", 0),
    action: "request_fix",
    duration: 0,
    rules: [],
  },
  {
    name: "a scan is no weakness to fix",
    incident: scanner,
    analysis: attack("scan"),
    proposal: propose("request_fix", 0),
    action: "escalate",
    duration: 0,
    rules: ["no_real_weakness"],
  },
  {
    name: "a real rush is no weakness to fix",
    incident: campus,
    analysis: rush,
    proposal: propose("request_fix", 0),
    action: "escalate",
    duration: 0,
    rules: ["no_real_weakness"],
  },
  {
    name: "a fix needs enough confidence",
    incident: login,
    analysis: attack("password_guessing", 0.4),
    proposal: propose("request_fix", 0),
    action: "escalate",
    duration: 0,
    rules: ["no_real_weakness"],
  },
];

describe("applyPolicy", () => {
  it.each(cases)("$name", ({ incident, analysis, proposal, action, duration, rules }) => {
    const final = applyPolicy(incident, analysis, proposal, policy);
    expect(final.action).toBe(action);
    expect(final.durationSeconds).toBe(duration);
    expect(final.rules).toEqual(rules);
    expect(final.reason.startsWith("Because.")).toBe(true);
  });

  it("explains every change in plain words", () => {
    expect(applyPolicy(visitor, unclear, propose("slow_down"), policy).reason).toBe(
      "Because. Policy changed slow_down to watch: an unclear verdict never blocks anyone.",
    );
    expect(applyPolicy(visitor, attack("flood"), propose("slow_down", 5), policy).reason).toBe(
      "Because. Policy: duration kept within the configured limits.",
    );
  });

  it("records what a fix should look at", () => {
    expect(
      applyPolicy(login, attack("password_guessing"), propose("request_fix", 0), policy).fix,
    ).toEqual({
      weakness: "password_guessing",
      endpoint: "/auth/login",
    });
    expect(applyPolicy(visitor, attack("flood"), propose("request_fix", 0), policy).fix).toEqual({
      weakness: "unlimited_endpoint_flood",
      endpoint: "/shops",
    });
  });

  it("never blocks on unclear, whatever the proposal and numbers (decoys aside)", () => {
    for (const incident of [visitor, campus, botnet, login])
      for (const action of ["watch", "slow_down", "trap", "request_fix", "escalate"] as const)
        for (const confidence of [0, 0.5, 1]) {
          const final = applyPolicy(incident, { ...unclear, confidence }, propose(action), policy);
          expect(["watch", "escalate"]).toContain(final.action);
        }
  });
});

describe("policy helpers", () => {
  it("knows a shared browsing address", () => {
    expect(isSharedBrowsing(campus, policy)).toBe(true);
    expect(isSharedBrowsing(botnet, policy)).toBe(false);
    expect(isSharedBrowsing(visitor, policy)).toBe(false);
  });

  it("finds no weakness for a flood on an endpoint with its own limit, or without a path", () => {
    const limited = { ...policy, endpointsWithOwnLimit: ["/shops"] };
    expect(weaknessFor(visitor, attack("flood"), limited)).toBeUndefined();
    expect(
      weaknessFor(
        { subjectKind: "visitor", signals: signals({ top_path: null }) },
        attack("flood"),
        policy,
      ),
    ).toBeUndefined();
  });
});
