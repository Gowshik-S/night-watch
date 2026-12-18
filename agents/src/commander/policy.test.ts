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
import type { VisitorProfile } from "../sentinel/signals.js";

const policy = testThresholds({
  policy: {
    minDurationSeconds: 60,
    maxDurationSeconds: 3_600,
    sharedMaxSlowSeconds: 120,
    minConfidenceToBlock: 0.7,
  },
}).policy;

const one = (s: PolicyIncident["signals"]): PolicyIncident => ({
  subjectKind: "visitor",
  subject: "v-1",
  visitorIds: ["v-1"],
  visitorProfiles: [],
  signals: s,
});
/** `n` visitors behind one address: the first `journeys` on normal journeys, `decoys` hitting decoys. */
const behind = (
  s: PolicyIncident["signals"],
  n: number,
  journeys: number,
  decoys = 0,
): PolicyIncident => {
  const visitorProfiles: VisitorProfile[] = Array.from({ length: n }, (_, i) => ({
    id: `s-${String(i)}`,
    requests: 100 - i,
    journey: i < journeys,
    decoy_hits: i >= n - decoys ? 1 : 0,
    decoy_key_uses: 0,
  }));
  return {
    subjectKind: "address",
    subject: "198.51.100.7",
    visitorIds: visitorProfiles.map((p) => p.id),
    visitorProfiles,
    signals: s,
  };
};

const visitor = one(signals());
const scanner = one(signals({ decoy_hits: 3, top_path: "/.env" }));
const oneDecoy = one(signals({ decoy_hits: 1, top_path: "/.env" }));
const campusSignals = signals({
  visitors: 30,
  journey_visitors: 27,
  browse_share: 0.9,
  user_agent: "browser",
  top_visitor_share: 0.05,
});
const campus = behind(campusSignals, 30, 27);
const campusScan = behind({ ...campusSignals, decoy_hits: 1 }, 30, 27, 1);
const allBrowsing = behind({ ...campusSignals, journey_visitors: 30, browse_share: 1 }, 30, 30);
const botnet = behind(signals({ visitors: 30, browse_share: 0.1 }), 30, 3);
const botnetScan = behind(signals({ visitors: 30, browse_share: 0.1, decoy_hits: 4 }), 30, 3, 2);
const login = one(signals({ top_path: "/auth/login", failed_logins: 40 }));
/** Visitors behind one address with their own decoy hits; the address sums them (plus `extra`). */
const shared = (hits: readonly number[], extra = 0): PolicyIncident => {
  const visitorProfiles: VisitorProfile[] = hits.map((decoy_hits, i) => ({
    id: `d-${String(i)}`,
    requests: 50 - i,
    journey: false,
    decoy_hits,
    decoy_key_uses: 0,
  }));
  const total = hits.reduce((sum, n) => sum + n, extra);
  return {
    subjectKind: "address",
    subject: "198.51.100.9",
    visitorIds: visitorProfiles.map((p) => p.id),
    visitorProfiles,
    signals: signals({ visitors: hits.length, browse_share: 0, decoy_hits: total }),
  };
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
  readonly targets?: string[];
}

const ids = (from: number, to: number): string[] =>
  Array.from({ length: to - from }, (_, i) => `s-${String(from + i)}`);

const cases: Case[] = [
  {
    name: "a confident flood verdict keeps its slow_down",
    incident: visitor,
    analysis: attack("flood"),
    proposal: propose("slow_down"),
    action: "slow_down",
    duration: 600,
    rules: [],
    targets: ["v-1"],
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
    targets: ["198.51.100.7"],
  },
  {
    name: "a real rush is never blocked, decoy hits or not",
    incident: behind({ ...campusSignals, decoy_hits: 3 }, 30, 27, 1),
    analysis: rush,
    proposal: propose("trap"),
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
    name: "several decoy hits allow a trap even at low confidence",
    incident: scanner,
    analysis: attack("scan", 0.3),
    proposal: propose("trap"),
    action: "trap",
    duration: 600,
    rules: ["decoy_allows_trap"],
  },
  {
    name: "one decoy hit allows a trap with a confident attack verdict",
    incident: oneDecoy,
    analysis: attack("scan", 0.85),
    proposal: propose("trap"),
    action: "trap",
    duration: 600,
    rules: ["decoy_allows_trap"],
  },
  {
    name: "one decoy hit alone is not enough for a trap at low confidence",
    incident: oneDecoy,
    analysis: attack("scan", 0.5),
    proposal: propose("trap"),
    action: "watch",
    duration: 0,
    rules: ["decoy_needs_more_evidence", "low_confidence_never_blocks"],
  },
  {
    name: "one decoy hit alone never traps on an unclear verdict",
    incident: oneDecoy,
    analysis: unclear,
    proposal: propose("trap"),
    action: "watch",
    duration: 0,
    rules: ["decoy_needs_more_evidence", "unclear_never_blocks"],
  },
  {
    name: "a confident attack verdict never traps a visitor who touched no decoy",
    incident: visitor,
    analysis: attack("flood", 0.95),
    proposal: propose("trap"),
    action: "slow_down",
    duration: 600,
    rules: ["no_decoy_visitors"],
    targets: ["v-1"],
  },
  {
    name: "two visitors behind one address with one decoy hit each are not trapped when unclear",
    incident: shared([1, 1]),
    analysis: unclear,
    proposal: propose("trap"),
    action: "watch",
    duration: 0,
    rules: ["decoy_needs_more_evidence", "unclear_never_blocks"],
  },
  {
    name: "decoy hits are counted per visitor, never pooled per address",
    incident: shared([1, 1]),
    analysis: attack("scan", 0.75),
    proposal: propose("trap"),
    action: "slow_down",
    duration: 600,
    rules: ["decoy_needs_more_evidence"],
    targets: ["d-0", "d-1"],
  },
  {
    name: "an address's decoy hits from visitors not in its profiles trap no one",
    incident: shared([0, 0], 4),
    analysis: attack("scan", 0.95),
    proposal: propose("trap"),
    action: "slow_down",
    duration: 600,
    rules: ["no_decoy_visitors"],
    targets: ["d-0", "d-1"],
  },
  {
    name: "only a visitor with enough decoy hits of their own is trapped",
    incident: shared([0, 2, 1]),
    analysis: attack("scan", 0.5),
    proposal: propose("trap"),
    action: "trap",
    duration: 600,
    rules: ["decoy_allows_trap", "decoy_visitors_only"],
    targets: ["d-1"],
  },
  {
    name: "a trap on an address only catches the visitors that hit decoys",
    incident: botnetScan,
    analysis: attack("scan"),
    proposal: propose("trap"),
    action: "trap",
    duration: 600,
    rules: ["decoy_allows_trap", "decoy_visitors_only"],
    targets: ["s-28", "s-29"],
  },
  {
    name: "a trap on an address with no decoy visitors becomes a slow_down of its suspects",
    incident: botnet,
    analysis: attack("flood"),
    proposal: propose("trap"),
    action: "slow_down",
    duration: 600,
    rules: ["no_decoy_visitors", "journey_visitors_spared"],
    targets: ids(3, 30),
  },
  {
    name: "a shared browsing address is never trapped, only briefly slowed",
    incident: campus,
    analysis: attack("flood"),
    proposal: propose("trap"),
    action: "slow_down",
    duration: 120,
    rules: [
      "shared_browsing_never_trapped",
      "journey_visitors_spared",
      "shared_browsing_brief_slow",
    ],
    targets: ids(27, 30),
  },
  {
    name: "a shared browsing address is not trapped even with a decoy hit",
    incident: campusScan,
    analysis: attack("scan"),
    proposal: propose("trap"),
    action: "slow_down",
    duration: 120,
    rules: [
      "shared_browsing_never_trapped",
      "journey_visitors_spared",
      "shared_browsing_brief_slow",
    ],
  },
  {
    name: "a shared browsing address is only briefly slowed, and only its suspects",
    incident: campus,
    analysis: attack("flood"),
    proposal: propose("slow_down", 3_000),
    action: "slow_down",
    duration: 120,
    rules: ["journey_visitors_spared", "shared_browsing_brief_slow"],
    targets: ids(27, 30),
  },
  {
    name: "an address where everyone is on a journey is only watched",
    incident: allBrowsing,
    analysis: attack("flood"),
    proposal: propose("slow_down"),
    action: "watch",
    duration: 0,
    rules: ["journey_visitors_spared", "no_suspect_visitors"],
    targets: ["198.51.100.7"],
  },
  {
    name: "an address that is not browsing can be slowed for longer",
    incident: botnet,
    analysis: attack("flood"),
    proposal: propose("slow_down", 900),
    action: "slow_down",
    duration: 900,
    rules: ["journey_visitors_spared"],
    targets: ids(3, 30),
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
    name: "password guessing is a real weakness, and the guesser is slowed meanwhile",
    incident: login,
    analysis: attack("password_guessing"),
    proposal: propose("request_fix", 0),
    action: "request_fix",
    duration: 300,
    rules: ["fix_with_slow_down"],
    targets: ["v-1"],
  },
  {
    name: "a flood on an endpoint without its own limit is a real weakness",
    incident: visitor,
    analysis: attack("flood"),
    proposal: propose("request_fix", 900),
    action: "request_fix",
    duration: 900,
    rules: ["fix_with_slow_down"],
  },
  {
    name: "a fix request on a shared address slows only its suspects, briefly",
    incident: campus,
    analysis: attack("flood"),
    proposal: propose("request_fix", 0),
    action: "request_fix",
    duration: 120,
    rules: ["journey_visitors_spared", "fix_with_slow_down", "shared_browsing_brief_slow"],
    targets: ids(27, 30),
  },
  {
    name: "a fix request with nobody to slow carries no duration",
    incident: allBrowsing,
    analysis: attack("flood"),
    proposal: propose("request_fix", 0),
    action: "request_fix",
    duration: 0,
    rules: ["journey_visitors_spared", "no_suspect_visitors"],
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
  it.each(cases)("$name", ({ incident, analysis, proposal, action, duration, rules, targets }) => {
    const final = applyPolicy(incident, analysis, proposal, policy);
    expect(final.action).toBe(action);
    expect(final.durationSeconds).toBe(duration);
    expect(final.rules).toEqual(rules);
    expect(final.reason.startsWith("Because.")).toBe(true);
    if (targets !== undefined) expect(final.targets).toEqual(targets);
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

  it("never traps a visitor without decoy touches of their own, whatever the verdict", () => {
    for (const incident of [visitor, campus, botnet, login, shared([0, 0], 9), shared([1, 0])])
      for (const analysis of [attack("scan", 1), attack("flood", 0.95), unclear, rush]) {
        const final = applyPolicy(incident, analysis, propose("trap"), policy);
        if (final.action !== "trap") continue;
        const own = new Map(incident.visitorProfiles.map((p) => [p.id, p.decoy_hits]));
        for (const target of final.targets) expect(own.get(target) ?? 0).toBeGreaterThan(0);
      }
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
