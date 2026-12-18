import type { Analysis } from "@night-watch/shared";
import { functionModel, scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { ANALYST_ID, analystInput, ruleBasedAnalysis } from "../analyst/analyst.js";
import { COMMANDER_ID, commanderInput, ruleBasedProposal } from "../commander/commander.js";
import { listEvents } from "../db/events.js";
import {
  cleanTempDirs,
  seedIncident,
  signals,
  testDb,
  testThresholds,
} from "../testing/support.js";
import { Advisors, unitsPerAnswer } from "./advisors.js";
import { ModelBudget } from "./budget.js";

afterEach(cleanTempDirs);

const policy = testThresholds().policy;
const flood = {
  subjectKind: "visitor" as const,
  triggers: ["high_rate" as const],
  signals: signals(),
};
const floodVerdict: Analysis = {
  verdict: "attack",
  confidence: 0.9,
  attack_type: "flood",
  evidence: "150 requests in 10 s from one script.",
};

function advisors(
  turns: Parameters<typeof scriptedModel>[0]["turns"],
  caps = { perIncident: 100, perHour: 100 },
) {
  const { db } = testDb();
  // Incidents 1 and 2 exist, so model_call events can point at them.
  seedIncident(db);
  seedIncident(db);
  const model = scriptedModel({ id: "scripted-advisors", turns });
  const budget = new ModelBudget(db, caps, () => 1_000);
  return { db, model, budget, advisors: new Advisors({ provider: model, budget, policy }) };
}

describe("Analyst through runJson", () => {
  it("returns a valid verdict from the model, with no tools offered and no raw logs sent", async () => {
    const { advisors: team, model, db } = advisors([JSON.stringify(floodVerdict)]);
    const advice = await team.analyse(1, flood);
    expect(advice).toEqual({ value: floodVerdict, source: "model", note: undefined });
    expect(model.calls).toBe(1);
    const request = model.requests[0];
    expect(request?.agent.id).toBe(ANALYST_ID);
    expect(request?.tools ?? []).toEqual([]);
    const sent = request?.messages.findLast((m) => m.role === "user")?.content;
    expect(sent).toBe(analystInput(flood));
    expect(JSON.stringify(sent)).not.toMatch(/visitor_id|v-|\d+\.\d+\.\d+\.\d+/);
    expect(request?.agent.instructions).toContain("Return only valid JSON");
    db.close();
  });

  it("repairs an invalid answer with one more turn", async () => {
    const {
      advisors: team,
      model,
      db,
    } = advisors(["Sure! It is an attack.", JSON.stringify(floodVerdict)]);
    expect((await team.analyse(1, flood)).source).toBe("model");
    expect(model.calls).toBe(2);
    db.close();
  });

  it("falls back to the rules when the answer stays invalid, and says so", async () => {
    const { advisors: team, db } = advisors([
      JSON.stringify({ ...floodVerdict, verdict: "maybe" }),
      JSON.stringify({ ...floodVerdict, confidence: 7 }),
    ]);
    const advice = await team.analyse(1, flood);
    expect(advice.source).toBe("rules");
    expect(advice.value).toEqual(ruleBasedAnalysis(flood));
    expect(advice.note).toMatch(
      /^analyst: model answer was invalid .*; used the rule-based answer$/,
    );
    db.close();
  });

  it("falls back when the model call fails", async () => {
    const { advisors: team, db } = advisors([new Error("503 from vendor"), new Error("503 again")]);
    const advice = await team.analyse(1, flood);
    expect(advice.source).toBe("rules");
    expect(advice.note).toMatch(/model (call failed|answer was invalid)/);
    db.close();
  });

  it("falls back without calling the model once the per-incident cap is reached", async () => {
    const {
      advisors: team,
      model,
      db,
      budget,
    } = advisors([JSON.stringify(floodVerdict)], { perIncident: 2, perHour: 100 });
    expect((await team.analyse(2, flood)).source).toBe("model");
    const capped = await team.analyse(2, flood);
    expect(capped.source).toBe("rules");
    expect(capped.note).toBe(
      "analyst: per-incident model call cap of 2 reached; used the rule-based answer",
    );
    expect(model.calls).toBe(1);
    expect(listEvents(db, { type: "model_call" })).toHaveLength(1);
    expect(budget.usedForIncident(2)).toBe(2);
    expect(budget.usedForIncident(1)).toBe(0);
    db.close();
  });

  it("falls back once the hourly cap is reached", async () => {
    const { advisors: team, model, db } = advisors(["unused"], { perIncident: 100, perHour: 1 });
    const advice = await team.analyse(1, flood);
    expect(model.calls).toBe(0);
    expect(advice.note).toBe(
      "analyst: per-hour model call cap of 1 reached; used the rule-based answer",
    );
    db.close();
  });

  it("uses the rules when no model is configured", async () => {
    const { db } = testDb();
    const team = new Advisors({
      provider: undefined,
      disabledReason: "ANTHROPIC_API_KEY is not set",
      budget: new ModelBudget(db, { perIncident: 1, perHour: 1 }),
      policy,
    });
    const advice = await team.analyse(1, flood);
    expect(advice.note).toBe("analyst: ANTHROPIC_API_KEY is not set; used the rule-based answer");
    const plain = new Advisors({
      provider: undefined,
      budget: new ModelBudget(db, { perIncident: 1, perHour: 1 }),
      policy,
    });
    expect((await plain.propose(1, flood, floodVerdict)).note).toBe(
      "commander: no model configured; used the rule-based answer",
    );
    db.close();
  });
});

describe("model call limits", () => {
  it("reserves every turn and every retry against the cap", () => {
    expect(unitsPerAnswer(1, 0)).toBe(2);
    expect(unitsPerAnswer(1, 3)).toBe(8);
  });

  it("retries a 5xx as configured and counts the retries", async () => {
    const { db } = testDb();
    seedIncident(db);
    const vendorDown = (): Error => Object.assign(new Error("vendor down"), { status: 503 });
    const model = scriptedModel({
      id: "scripted-retry",
      turns: [vendorDown(), JSON.stringify(floodVerdict)],
    });
    const budget = new ModelBudget(db, { perIncident: 100, perHour: 100 }, () => 1_000);
    const team = new Advisors({
      provider: model,
      budget,
      policy,
      modelRetries: 2,
      retryDelayMs: 1,
    });
    expect((await team.analyse(1, flood)).source).toBe("model");
    expect(model.calls).toBe(2);
    expect(budget.usedForIncident(1)).toBe(6);
    db.close();
  });

  it("does not retry by default, so one answer costs at most 1 + maxRepairs calls", async () => {
    const { db } = testDb();
    seedIncident(db);
    const model = scriptedModel({
      id: "scripted-no-retry",
      turns: [Object.assign(new Error("vendor down"), { status: 503 }), "unused"],
    });
    const budget = new ModelBudget(db, { perIncident: 100, perHour: 100 }, () => 1_000);
    const team = new Advisors({ provider: model, budget, policy });
    expect((await team.analyse(1, flood)).source).toBe("rules");
    expect(model.calls).toBe(1);
    expect(budget.usedForIncident(1)).toBe(2);
    db.close();
  });

  function hanging(id: string) {
    return functionModel({
      id,
      respond: (request) =>
        new Promise((_, reject) => {
          request.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    });
  }

  it("gives up on a model that does not answer in time", async () => {
    const { db } = testDb();
    seedIncident(db);
    const team = new Advisors({
      provider: hanging("hanging"),
      budget: new ModelBudget(db, { perIncident: 100, perHour: 100 }),
      policy,
      timeoutMs: 50,
    });
    const advice = await team.analyse(1, flood);
    expect(advice.source).toBe("rules");
    expect(advice.note).toBe(
      "analyst: model call timed out after 50 ms; used the rule-based answer",
    );
    db.close();
  });

  it("stops a model call at shutdown and fails instead of deciding by rules", async () => {
    const { db } = testDb();
    seedIncident(db);
    const controller = new AbortController();
    const team = new Advisors({
      provider: hanging("hanging-shutdown"),
      budget: new ModelBudget(db, { perIncident: 100, perHour: 100 }),
      policy,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    const advice = team.analyse(1, flood);
    setTimeout(() => {
      controller.abort();
    }, 10);
    await expect(advice).rejects.toThrow();
    db.close();
  });

  it("lets a call in flight finish within the shutdown grace", async () => {
    const { db } = testDb();
    seedIncident(db);
    const controller = new AbortController();
    const late = functionModel({
      id: "late",
      respond: (request) =>
        new Promise((resolve, reject) => {
          request.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
          setTimeout(() => {
            resolve({ content: JSON.stringify(floodVerdict) });
          }, 50);
        }),
    });
    const team = new Advisors({
      provider: late,
      budget: new ModelBudget(db, { perIncident: 100, perHour: 100 }),
      policy,
      signal: controller.signal,
      shutdownGraceMs: 10_000,
    });
    const advice = team.analyse(1, flood);
    controller.abort();
    expect((await advice).source).toBe("model");
    db.close();
  });

  it("stops a call in flight once the shutdown grace is over", async () => {
    const { db } = testDb();
    seedIncident(db);
    const controller = new AbortController();
    const team = new Advisors({
      provider: hanging("hanging-grace"),
      budget: new ModelBudget(db, { perIncident: 100, perHour: 100 }),
      policy,
      timeoutMs: 60_000,
      signal: controller.signal,
      shutdownGraceMs: 20,
    });
    controller.abort();
    await expect(team.analyse(1, flood)).rejects.toThrow();
    db.close();
  });
});

describe("Commander through runJson", () => {
  it("returns a valid proposal from the model", async () => {
    const proposal = { action: "slow_down", duration_seconds: 600, reason: "Slow the script." };
    const { advisors: team, model, db } = advisors([JSON.stringify(proposal)]);
    expect(await team.propose(1, flood, floodVerdict)).toEqual({
      value: proposal,
      source: "model",
      note: undefined,
    });
    expect(model.requests[0]?.agent.id).toBe(COMMANDER_ID);
    expect(model.requests[0]?.messages.findLast((m) => m.role === "user")?.content).toBe(
      commanderInput(flood, floodVerdict, policy),
    );
    db.close();
  });

  it("rejects an action outside the fixed list and falls back", async () => {
    const bad = JSON.stringify({ action: "ban_forever", duration_seconds: 1, reason: "x" });
    const { advisors: team, db } = advisors([bad, bad]);
    const advice = await team.propose(1, flood, floodVerdict);
    expect(advice).toMatchObject({
      source: "rules",
      value: ruleBasedProposal(floodVerdict, policy),
    });
    db.close();
  });
});

describe("rule-based answers", () => {
  it("names each traffic pattern from the numbers alone", () => {
    expect(ruleBasedAnalysis(flood)).toMatchObject({ verdict: "attack", attack_type: "flood" });
    expect(ruleBasedAnalysis({ ...flood, signals: signals({ decoy_hits: 4 }) })).toMatchObject({
      verdict: "attack",
      attack_type: "scan",
    });
    expect(
      ruleBasedAnalysis({ ...flood, signals: signals({ failed_logins: 30, login_attempts: 30 }) }),
    ).toMatchObject({ attack_type: "password_guessing" });
    expect(
      ruleBasedAnalysis({
        subjectKind: "address",
        triggers: [],
        signals: signals({ visitors: 12, browse_share: 1, user_agent: "browser" }),
      }),
    ).toMatchObject({ verdict: "real_rush", attack_type: null });
    expect(
      ruleBasedAnalysis({
        ...flood,
        triggers: ["failed_logins"],
        signals: signals({
          rps: 1,
          user_agent: "browser",
          journey_stages: 3,
          top_path_share: 0.4,
          failed_logins: 5,
          login_attempts: 10,
        }),
      }),
    ).toMatchObject({ verdict: "unclear" });
  });

  it("judges a flood by its shape, whatever user agent it sends", () => {
    const disguised = ruleBasedAnalysis({ ...flood, signals: signals({ user_agent: "browser" }) });
    expect(disguised).toMatchObject({ verdict: "attack", attack_type: "flood", confidence: 0.75 });
    expect(disguised.evidence).toContain("browser user agent");
    // A script user agent only adds a little confidence.
    expect(ruleBasedAnalysis(flood).confidence).toBe(0.8);
    // Enough to slow it down under the default policy, with no model at all.
    expect(disguised.confidence).toBeGreaterThanOrEqual(policy.minConfidenceToBlock);
    // Many rotating visitors behind one address, none browsing, all on one path.
    expect(
      ruleBasedAnalysis({
        subjectKind: "address",
        triggers: ["busy_address", "many_visitors"],
        signals: signals({
          visitors: 25,
          journey_visitors: 0,
          browse_share: 0,
          top_visitor_share: 0.05,
          top_path_share: 0.95,
          user_agent: "browser",
        }),
      }),
    ).toMatchObject({ verdict: "attack", attack_type: "flood" });
  });

  it("judges a scanner by its shape, whatever user agent it sends", () => {
    const decoys = signals({ decoy_hits: 3, errors: 20, error_ratio: 0.8, user_agent: "browser" });
    expect(ruleBasedAnalysis({ ...flood, signals: decoys })).toMatchObject({
      verdict: "attack",
      attack_type: "scan",
      confidence: 0.9,
    });
    // No decoy hit, but many missing pages across many paths.
    const probing = signals({
      errors: 40,
      error_ratio: 0.9,
      distinct_paths: 30,
      top_path_share: 0.05,
      journey_stages: 0,
      user_agent: "browser",
    });
    expect(
      ruleBasedAnalysis({ ...flood, triggers: ["many_errors"], signals: probing }),
    ).toMatchObject({ verdict: "attack", attack_type: "scan", confidence: 0.75 });
    // One stray decoy hit with no errors is weak evidence: below the trap floor.
    const stray = ruleBasedAnalysis({
      ...flood,
      signals: signals({ decoy_hits: 1, user_agent: "browser" }),
    });
    expect(stray).toMatchObject({ verdict: "attack", attack_type: "scan" });
    expect(stray.confidence).toBeLessThan(policy.decoyTrapMinConfidence);
  });

  it("still sees a rush without trusting its user agent", () => {
    const rush = signals({ visitors: 12, browse_share: 0.9, journey_stages: 4 });
    expect(
      ruleBasedAnalysis({
        subjectKind: "address",
        triggers: [],
        signals: { ...rush, user_agent: "mixed" },
      }),
    ).toMatchObject({ verdict: "real_rush", confidence: 0.7 });
  });

  it("proposes the mildest action for each verdict", () => {
    const verdict = (v: Partial<Analysis>): Analysis => ({ ...floodVerdict, ...v });
    expect(
      ruleBasedProposal(verdict({ verdict: "real_rush", attack_type: null }), policy).action,
    ).toBe("watch");
    expect(
      ruleBasedProposal(verdict({ verdict: "unclear", attack_type: null }), policy).action,
    ).toBe("watch");
    expect(ruleBasedProposal(verdict({ attack_type: "scan" }), policy).action).toBe("trap");
    expect(ruleBasedProposal(verdict({ attack_type: "password_guessing" }), policy)).toMatchObject({
      action: "slow_down",
      reason: expect.stringContaining("password guessing") as string,
    });
    expect(ruleBasedProposal(verdict({ attack_type: "other" }), policy).action).toBe("escalate");
  });
});
