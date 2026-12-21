import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import type {
  ActionStateResponse,
  Analysis,
  Limit,
  LimitRequest,
  Proposal,
} from "@night-watch/shared";
import { afterEach, describe, expect, it } from "vitest";
import { listActions } from "../db/actions.js";
import { saveCheckpoint, setWorkflowStatus } from "../db/checkpoints.js";
import type { Db } from "../db/database.js";
import { listDecisions } from "../db/decisions.js";
import { listEvents } from "../db/events.js";
import { requireIncident } from "../db/incidents.js";
import { Advisors } from "../models/advisors.js";
import { ModelBudget } from "../models/budget.js";
import type { LimitsClient, PutOutcome } from "../responder/limits-client.js";
import { Responder } from "../responder/responder.js";
import {
  cleanTempDirs,
  scriptedAgents,
  seedIncident,
  signals,
  testDb,
  testThresholds,
} from "../testing/support.js";
import { createIncidentRunner } from "./runner.js";
import type { StepDeps } from "./steps.js";

afterEach(cleanTempDirs);

class CountingShop implements LimitsClient {
  readonly puts: LimitRequest[] = [];
  put(_visitorId: string, request: LimitRequest): Promise<PutOutcome> {
    this.puts.push(request);
    return Promise.resolve({ status: "applied", state: "active" });
  }
  list(): Promise<{ boot_id: string; limits: Limit[] }> {
    return Promise.resolve({ boot_id: "0000000000000000", limits: [] });
  }
  byAction(actionId: string): Promise<ActionStateResponse> {
    return Promise.resolve({
      boot_id: "0000000000000000",
      action_id: actionId,
      state: "unknown",
      applied: false,
      limit: null,
    });
  }
}

const policy = testThresholds().policy;

function deps(
  db: Db,
  analysis: Analysis | string,
  proposal: Proposal | string,
  shop = new CountingShop(),
) {
  const model = scriptedAgents({ analyse: () => analysis, propose: () => proposal });
  const advisors = new Advisors({
    provider: model,
    budget: new ModelBudget(db, { perIncident: 100, perHour: 100 }),
    policy,
  });
  // A fixed clock: a re-run computes the same expiry, so nothing depends on timing.
  const now = (): number => 1_800_000_000_000;
  const responder = new Responder(db, { client: shop, now });
  const stepDeps: StepDeps = { db, advisors, responder, policy, now };
  return { stepDeps, model, shop };
}

const flood: Analysis = {
  verdict: "attack",
  confidence: 0.9,
  attack_type: "flood",
  evidence: "150 requests in 10 s.",
};
const slow: Proposal = { action: "slow_down", duration_seconds: 300, reason: "Slow the script." };
/** The live dry run: one visitor, 220 requests in 10 s on /shops, browser user agent, no journey. */
const drill = signals({ requests: 220, rps: 22, user_agent: "browser" });

describe("incident workflow", () => {
  it("runs analyse, decide and respond, one checkpoint per step", async () => {
    const { db } = testDb();
    const incidentId = seedIncident(db, { subject: "v-flood" });
    const { stepDeps, shop, model } = deps(db, flood, slow);
    const checkpoints: AgentWorkflowCheckpoint[] = [];
    const incidents = createIncidentRunner({
      deps: stepDeps,
      onEvent: (event) => {
        if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined)
          checkpoints.push(event.checkpoint);
      },
    });
    const result = await incidents.run(incidentId);
    expect(result.status).toBe("succeeded");
    expect(result.output).toMatchObject({
      action: "slow_down",
      actions: [{ target: "v-flood", status: "done" }],
    });
    expect(
      checkpoints.filter((c) => c.phase === "after_superstep").map((c) => c.nextNodeIds),
    ).toEqual([["analyse"], ["decide"], ["respond"], ["output"], []]);
    expect(model.calls).toBe(2);
    expect(shop.puts).toHaveLength(1);
    const [decision] = listDecisions(db, incidentId);
    expect(decision).toMatchObject({
      finalAction: "slow_down",
      analysisSource: "model",
      proposalSource: "model",
    });
    expect(decision?.analysis.evidence).toBe(flood.evidence);
    expect(requireIncident(db, incidentId)).toMatchObject({ status: "acted", decidedRevision: 1 });
    db.close();
  });

  it("re-running a finished incident changes nothing outside", async () => {
    const { db } = testDb();
    const incidentId = seedIncident(db, { subject: "v-rerun" });
    const { stepDeps, shop, model } = deps(db, flood, slow);
    const incidents = createIncidentRunner({ deps: stepDeps });
    await incidents.run(incidentId);
    await incidents.run(incidentId);
    expect(listDecisions(db)).toHaveLength(1);
    expect(listActions(db)).toHaveLength(1);
    expect(shop.puts).toHaveLength(1);
    // The second run asked the Analyst again but not the Commander: the decision was already recorded.
    expect(model.calls).toBe(3);

    // New evidence bumps the revision: a new decision, but the limit in force already covers it.
    seedIncident(db, { subject: "v-rerun" });
    expect(requireIncident(db, incidentId).revision).toBe(2);
    await incidents.run(incidentId);
    expect(listDecisions(db).map((d) => d.incidentRevision)).toEqual([1, 2]);
    expect(listActions(db).map((a) => a.status)).toEqual(["done", "skipped"]);
    expect(shop.puts).toHaveLength(1);
    expect(requireIncident(db, incidentId)).toMatchObject({ status: "acted", decidedRevision: 2 });
    db.close();
  });

  it("resumes from the checkpoint before respond without applying anything twice", async () => {
    const { db } = testDb();
    const incidentId = seedIncident(db);
    const { stepDeps, shop } = deps(db, flood, slow);
    const checkpoints: AgentWorkflowCheckpoint[] = [];
    const ran: string[] = [];
    const incidents = createIncidentRunner({
      deps: stepDeps,
      onEvent: (event) => {
        if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined)
          checkpoints.push(event.checkpoint);
        if (event.kind === "workflow.step.finished" && event.nodeId !== undefined)
          ran.push(event.nodeId);
      },
    });
    await incidents.run(incidentId);
    const saved = checkpoints.find((c) => c.nextNodeIds.includes("respond"));
    if (saved === undefined) throw new Error("no checkpoint before respond");
    // As if the process died while respond was running: the stored checkpoint is the one before it.
    saveCheckpoint(db, incidentId, "run-before-crash", saved, 1);
    setWorkflowStatus(db, incidentId, "running", 1);
    expect(incidents.unfinished()).toEqual([incidentId]);
    ran.length = 0;
    const resumed = await incidents.resume(incidentId);
    expect(resumed.status).toBe("succeeded");
    expect(ran).toEqual(["respond", "output"]);
    expect(incidents.unfinished()).toEqual([]);
    expect(listEvents(db, { type: "incident_resumed" })[0]?.data).toMatchObject({
      incident_id: incidentId,
      step: "respond",
      step_index: 3,
      total_steps: 4,
    });
    expect(shop.puts).toHaveLength(1);
    expect(listActions(db)).toHaveLength(1);
    db.close();
  });

  it("never blocks on an unclear verdict, even when the Commander asks to", async () => {
    const { db } = testDb();
    const incidentId = seedIncident(db);
    const unclear: Analysis = {
      verdict: "unclear",
      confidence: 0.9,
      attack_type: null,
      evidence: "Mixed numbers.",
    };
    const { stepDeps, shop } = deps(db, unclear, {
      action: "trap",
      duration_seconds: 600,
      reason: "Trap it.",
    });
    await createIncidentRunner({ deps: stepDeps }).run(incidentId);
    const [decision] = listDecisions(db);
    expect(decision).toMatchObject({ finalAction: "watch", policyRules: ["unclear_never_blocks"] });
    expect(shop.puts).toHaveLength(0);
    expect(requireIncident(db, incidentId).status).toBe("watching");
    db.close();
  });

  it("falls back to the rules on invalid model output and says so in the decision", async () => {
    const { db } = testDb();
    const incidentId = seedIncident(db);
    const { stepDeps } = deps(db, "definitely an attack", "slow it down please");
    await createIncidentRunner({ deps: stepDeps }).run(incidentId);
    const [decision] = listDecisions(db);
    expect(decision).toMatchObject({
      analysisSource: "rules",
      proposalSource: "rules",
      finalAction: "slow_down",
    });
    expect(decision?.notes).toMatch(
      /analyst: model answer was invalid.*commander: model answer was invalid/,
    );
    db.close();
  });

  it("records a fix request for a real weak spot", async () => {
    const { db } = testDb();
    const incidentId = seedIncident(db, {
      signals: signals({ top_path: "/auth/login", failed_logins: 40, login_attempts: 40 }),
    });
    const guessing: Analysis = {
      verdict: "attack",
      confidence: 0.95,
      attack_type: "password_guessing",
      evidence: "40 failed logins.",
    };
    const { stepDeps } = deps(db, guessing, {
      action: "request_fix",
      duration_seconds: 0,
      reason: "Login needs a limit.",
    });
    await createIncidentRunner({ deps: stepDeps }).run(incidentId);
    expect(listEvents(db, { type: "fix_requested" })[0]?.data).toMatchObject({
      weakness: "password_guessing",
      endpoint: "/auth/login",
    });
    expect(requireIncident(db, incidentId).status).toBe("fix_requested");
    // The guesser is slowed down while the fix is made.
    expect(listActions(db).map((a) => [a.kind, a.status])).toEqual([["slow_down", "done"]]);
    db.close();
  });

  it("slows a clear-cut flood the model was only moderately sure of (the live dry run)", async () => {
    const { db } = testDb();
    const incidentId = seedIncident(db, { subject: "v-drill", signals: drill });
    const moderate: Analysis = {
      verdict: "attack",
      confidence: 0.6,
      attack_type: "flood",
      evidence: "User agent says browser, could be spoofed, so confidence is moderate.",
    };
    const { stepDeps, shop } = deps(db, moderate, slow);
    await createIncidentRunner({ deps: stepDeps }).run(incidentId);
    const [decision] = listDecisions(db);
    expect(decision).toMatchObject({
      finalAction: "slow_down",
      analysisSource: "model+rules_floor",
      analysis: { verdict: "attack", confidence: 0.75, attack_type: "flood" },
    });
    expect(decision?.policyRules).not.toContain("low_confidence_never_blocks");
    expect(decision?.notes).toContain("the rules' 75% is the floor");
    expect(shop.puts).toHaveLength(1);
    expect(listEvents(db, { type: "decision_recorded" })[0]?.data).toMatchObject({
      analysis_source: "model+rules_floor",
    });
    db.close();
  });

  it("slows the same flood when no model is available", async () => {
    const { db } = testDb();
    const incidentId = seedIncident(db, { subject: "v-drill", signals: drill });
    const { stepDeps, shop } = deps(db, flood, slow);
    const advisors = new Advisors({
      provider: undefined,
      budget: new ModelBudget(db, { perIncident: 100, perHour: 100 }),
      policy,
    });
    await createIncidentRunner({ deps: { ...stepDeps, advisors } }).run(incidentId);
    expect(listDecisions(db)[0]).toMatchObject({
      finalAction: "slow_down",
      analysisSource: "rules",
      analysis: { confidence: 0.75, attack_type: "flood" },
    });
    expect(shop.puts).toHaveLength(1);
    db.close();
  });

  it("never limits a student rush, even when the model calls it an attack", async () => {
    const { db } = testDb();
    const students = Array.from({ length: 30 }, (_, i) => ({
      id: `s-${String(i)}`,
      requests: 12,
      journey: true,
      decoy_hits: 0,
      decoy_key_uses: 0,
    }));
    const incidentId = seedIncident(db, {
      subjectKind: "address",
      subject: "198.51.100.20",
      address: "198.51.100.20",
      triggers: ["busy_address", "many_visitors"],
      visitorIds: students.map((s) => s.id),
      visitorProfiles: students,
      signals: signals({
        requests: 360,
        rps: 36,
        visitors: 30,
        journey_visitors: 30,
        browse_share: 1,
        top_visitor_share: 0.04,
        journey_stages: 4,
        top_path_share: 0.4,
        distinct_paths: 12,
        user_agent: "browser",
      }),
    });
    const { stepDeps, shop } = deps(db, flood, slow);
    await createIncidentRunner({ deps: stepDeps }).run(incidentId);
    const [decision] = listDecisions(db);
    expect(decision).toMatchObject({ finalAction: "watch", analysisSource: "model" });
    expect(decision?.notes).not.toContain("floor");
    expect(shop.puts).toHaveLength(0);
    db.close();
  });

  it("decides a growing incident again, says why, and keeps one decision per revision", async () => {
    const { db } = testDb();
    const before = signals({ requests: 70, rps: 7, user_agent: "browser" });
    const incidentId = seedIncident(db, { subject: "v-grow", signals: before });
    const { stepDeps } = deps(db, flood, slow);
    const runner = createIncidentRunner({ deps: stepDeps });
    await runner.run(incidentId);
    expect(requireIncident(db, incidentId)).toMatchObject({
      decidedSnapshot: { triggers: ["high_rate"], signals: before },
      escalationDecidedMs: null,
    });
    seedIncident(db, { subject: "v-grow", signals: drill, seenMs: 9_000 });
    await runner.run(incidentId);
    await runner.run(incidentId);
    const decisions = listDecisions(db, incidentId);
    expect(decisions.map((d) => d.incidentRevision)).toEqual([1, 2]);
    expect(decisions[1]?.notes).toContain(
      "sentinel: decided again because the incident grew: rate doubled (7 to 22 requests/s)",
    );
    expect(requireIncident(db, incidentId)).toMatchObject({
      decidedRevision: 2,
      escalationDecidedMs: 9_000,
    });
    db.close();
  });

  it("fails the run for an incident that does not exist", async () => {
    const { db } = testDb();
    const { stepDeps } = deps(db, flood, slow);
    const result = await createIncidentRunner({ deps: stepDeps }).run(999);
    expect(result.status).toBe("failed");
    db.close();
  });
});
