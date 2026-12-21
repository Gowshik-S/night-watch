import type { Analysis } from "@night-watch/shared";
import { describe, expect, it } from "vitest";
import { signals } from "../testing/support.js";
import { ruleBasedAnalysis, type AnalystIncident } from "./analyst.js";
import { applyEvidenceFloor, clearCutPattern } from "./floor.js";

const FLOOD_RPS = 9;

/** The live dry run: one visitor, 220 requests in 10 s on /shops, browser user agent, no journey. */
const drill: AnalystIncident = {
  subjectKind: "visitor",
  triggers: ["high_rate"],
  signals: signals({ requests: 220, rps: 22, user_agent: "browser" }),
};
const modelSaid: Analysis = {
  verdict: "attack",
  confidence: 0.6,
  attack_type: "flood",
  evidence: "User agent says browser, could be spoofed, so confidence is moderate.",
};
/** A student rush behind one campus address: many visitors on normal journeys, from browsers. */
const rush: AnalystIncident = {
  subjectKind: "address",
  triggers: ["busy_address", "many_visitors"],
  signals: signals({
    requests: 400,
    rps: 40,
    visitors: 30,
    journey_visitors: 30,
    browse_share: 1,
    top_visitor_share: 0.05,
    journey_stages: 4,
    top_path_share: 0.4,
    distinct_paths: 12,
    user_agent: "browser",
  }),
};
const guessing: AnalystIncident = {
  subjectKind: "visitor",
  triggers: ["failed_logins"],
  signals: signals({
    rps: 2,
    top_path: "/auth/login",
    login_attempts: 30,
    failed_logins: 30,
    user_agent: "browser",
  }),
};

describe("clearCutPattern", () => {
  it("sees the drill as a clear-cut flood, whatever its user agent", () => {
    expect(clearCutPattern(drill, FLOOD_RPS)).toEqual({
      attackType: "flood",
      rules: ruleBasedAnalysis(drill),
    });
    expect(clearCutPattern(drill, FLOOD_RPS)?.rules.confidence).toBe(0.75);
  });

  it("needs the rate threshold and few paths for a flood", () => {
    const slower = { ...drill, signals: { ...drill.signals, rps: 8.9 } };
    expect(clearCutPattern(slower, FLOOD_RPS)).toBeUndefined();
    const spread = { ...drill, signals: { ...drill.signals, distinct_paths: 4 } };
    expect(clearCutPattern(spread, FLOOD_RPS)).toBeUndefined();
  });

  it("sees password guessing", () => {
    expect(clearCutPattern(guessing, FLOOD_RPS)?.attackType).toBe("password_guessing");
  });

  it("never applies to a rush, a shared address, a journey or an SSH incident", () => {
    expect(clearCutPattern(rush, FLOOD_RPS)).toBeUndefined();
    // A fast address where one visitor makes most of the traffic is still a shared address.
    const sharedFlood: AnalystIncident = {
      subjectKind: "address",
      triggers: ["high_rate"],
      signals: { ...drill.signals, visitors: 3, top_visitor_share: 0.9 },
    };
    expect(clearCutPattern(sharedFlood, FLOOD_RPS)).toBeUndefined();
    const journey = { ...drill, signals: { ...drill.signals, journey_visitors: 1 } };
    expect(clearCutPattern(journey, FLOOD_RPS)).toBeUndefined();
    const ssh: AnalystIncident = {
      subjectKind: "address",
      triggers: ["ssh_guessing"],
      signals: signals({
        ssh: {
          failed_logins: 40,
          logins: 0,
          sessions_without_login: 0,
          usernames: ["root"],
          commands: [],
          command_count: 0,
          distinct_passwords: 40,
        },
      }),
    };
    expect(clearCutPattern(ssh, FLOOD_RPS)).toBeUndefined();
  });
});

describe("applyEvidenceFloor", () => {
  it("raises the model's moderate flood verdict to the rules' confidence, and says so", () => {
    const floor = applyEvidenceFloor(modelSaid, drill, FLOOD_RPS);
    expect(floor.floored).toBe(true);
    expect(floor.analysis).toMatchObject({
      verdict: "attack",
      confidence: 0.75,
      attack_type: "flood",
    });
    expect(floor.analysis.evidence).toContain(modelSaid.evidence);
    expect(floor.analysis.evidence).toContain("Rules: 22 requests/s");
    expect(floor.note).toBe(
      "analyst: the model said attack/flood at 60%, but the measured flood is clear-cut, so the rules' 75% is the floor",
    );
  });

  it("keeps a model that is surer than the rules", () => {
    const sure = { ...modelSaid, confidence: 0.95 };
    expect(applyEvidenceFloor(sure, drill, FLOOD_RPS)).toEqual({
      analysis: sure,
      floored: false,
      note: undefined,
    });
  });

  it("leaves an unclear or real-rush verdict to the safety rules", () => {
    for (const verdict of ["real_rush", "unclear"] as const) {
      const said: Analysis = { verdict, confidence: 0.9, attack_type: null, evidence: "Browser." };
      expect(applyEvidenceFloor(said, drill, FLOOD_RPS).floored).toBe(false);
    }
  });

  it("fills in the measured attack type when the model gave none", () => {
    const said: Analysis = { ...modelSaid, attack_type: null, confidence: 0.4 };
    const floor = applyEvidenceFloor(said, drill, FLOOD_RPS);
    expect(floor.analysis).toMatchObject({ confidence: 0.75, attack_type: "flood" });
    expect(floor.note).toContain("the model said attack/unknown at 40%");
  });

  it("floors password guessing too", () => {
    const said: Analysis = { ...modelSaid, attack_type: "password_guessing", confidence: 0.5 };
    expect(applyEvidenceFloor(said, guessing, FLOOD_RPS).analysis.confidence).toBe(0.85);
  });

  it("never touches a rush, whatever the model says", () => {
    for (const said of [
      { ...modelSaid, confidence: 0.9 },
      { ...modelSaid, confidence: 0.3 },
      { verdict: "real_rush", confidence: 0.6, attack_type: null, evidence: "Students." } as const,
    ]) {
      expect(applyEvidenceFloor(said, rush, FLOOD_RPS)).toEqual({
        analysis: said,
        floored: false,
        note: undefined,
      });
    }
  });
});
