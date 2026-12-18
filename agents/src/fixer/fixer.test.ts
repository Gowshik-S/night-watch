import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getWorkflow } from "../db/checkpoints.js";
import { listEvents, type EventType } from "../db/events.js";
import { FIX_WORKFLOW } from "../db/workflow-kinds.js";
import { lazyJournalStore } from "../workflow/journal.js";
import { cleanTempDirs, testDb } from "../testing/support.js";
import {
  commitsOn,
  FIX_FILE,
  FakeGitHub,
  fixerHarness,
  gitFixture,
  passwordGuessingIncident,
  remoteBranches,
  restartedProcess,
} from "../testing/fixer-support.js";
import type { Exec, ExecRecord } from "./exec.js";
import type { FixerDeps } from "./fixer.js";
import { Git } from "./git.js";
import { GitHub } from "./github.js";
import { runTirion } from "./tirion.js";
import { FixerService } from "./service.js";
import { listFixes, listSteps } from "./store.js";

afterEach(cleanTempDirs);

/** No command anywhere may merge: not `git merge`, not `gh pr merge`. */
function expectNoMerge(records: readonly ExecRecord[]): void {
  expect(records.filter((r) => r.args.includes("merge"))).toEqual([]);
}

const never = (): Promise<never> => new Promise<never>(() => undefined);

async function waitFor(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("Fixer and Judge", () => {
  it("takes a password-guessing attack all the way to a pull request, and never merges", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    const incidentId = await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture);
    await new FixerService(h.deps).drain();

    const [fix] = listFixes(db);
    expect(fix?.failure).toBeNull();
    expect(fix).toMatchObject({
      incidentId,
      branch: `fix/incident-${String(incidentId)}`,
      status: "pr_open",
      tirionRuns: 1,
      tirionOutcome: "succeeded",
      tirionSession: `nw-incident-${String(incidentId)}`,
      costUsd: 0.25,
      vortex: "active",
    });
    expect(fix?.qualityGate).toMatch(/^passed/);
    expect(existsSync(join(fixture.fixesDir, String(incidentId), FIX_FILE))).toBe(true);
    expect(await commitsOn(fixture, fix?.branch ?? "")).toBe(
      `Fix no failed-login lockout on /auth/login found by Night Watch incident ${String(incidentId)}`,
    );
    expect(await remoteBranches(fixture)).toContain(`fix/incident-${String(incidentId)}`);
    expect(h.github.prs).toHaveLength(1);
    expect(h.github.prs[0]?.body).toMatch(/attack replay \| passed/);
    expect(h.github.prs[0]?.body).toMatch(/student rush replay \| passed/);
    expect(h.github.prs[0]?.body).toMatch(/never merges/);
    expectNoMerge(h.records);

    // The dashboard's events, with the payloads its event map expects.
    const data = (filter: { type: EventType }) => listEvents(db, filter).map((e) => e.data);
    expect(data({ type: "fix_started" })).toEqual([
      expect.objectContaining({ branch: fix?.branch, run_id: `nw-incident-${String(incidentId)}` }),
    ]);
    expect(data({ type: "tirion_run_finished" })).toEqual([
      expect.objectContaining({ ok: true, summary: expect.any(String) as string }),
    ]);
    const checks = data({ type: "judge_check" });
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((c) => typeof c.check === "string" && c.passed === true)).toBe(true);
    expect(data({ type: "pr_opened" })).toEqual([
      expect.objectContaining({
        url: h.github.prs[0]?.url,
        number: expect.any(Number) as number,
        branch: fix?.branch,
      }),
    ]);
    expect(data({ type: "sonar_gate" })).toEqual([expect.objectContaining({ status: "passed" })]);
    expect(data({ type: "fix_failed" })).toEqual([]);
    expect(listEvents(db, { type: "incident_resumed" })).toHaveLength(0);

    // Tirion got the exact headless flags, inside the worktree, and none of our secrets.
    const calls = readFileSync(fixture.tirionLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { args: string[]; cwd: string; env: string[] });
    const run = calls.find((c) => c.args.includes("--prompt"));
    expect(run?.args).toEqual(
      expect.arrayContaining([
        "--format",
        "result-json",
        "--prompt-permission-mode",
        "fail-on-ask",
        "--timeout",
        "60",
        "--build-base-model",
        "claude-opus-5-5",
        "--reasoning-effort",
        "high",
      ]),
    );
    expect(run?.cwd).toContain(join("fixes", String(incidentId)));
    expect(run?.env).not.toContain("ANTHROPIC_API_KEY");
    expect(calls[0]?.args).toEqual(["vortex", "status"]);
    db.close();
  });

  it("rejects a fix that blocks the student rush, after one retry", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, { mode: "block-all" });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix?.status).toBe("rejected");
    expect(fix?.tirionRuns).toBe(2);
    expect(fix?.failure).toMatch(/blocks real students/);
    expect(listEvents(db, { type: "fix_failed" }).map((e) => e.data)).toEqual([
      expect.objectContaining({ stage: "judge", status: "rejected" }),
    ]);
    expect(listEvents(db, { type: "judge_check" }).some((e) => e.data.passed === false)).toBe(true);
    expect(h.github.prs).toHaveLength(0);
    expect(await remoteBranches(fixture)).not.toContain("fix/");
    expectNoMerge(h.records);
    db.close();
  });

  it("accepts a fix on the retry after the Judge gave Tirion the failure", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, { mode: "bad-then-good" });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix).toMatchObject({ status: "pr_open", tirionRuns: 2 });
    const retryTask = readFileSync(
      join(fixture.fixesDir, ".tasks", `incident-${String(fix?.incidentId)}-2.md`),
      "utf8",
    );
    expect(retryTask).toMatch(/JUDGE_FAILURE_OUTPUT[\s\S]*blocks real students/);
    db.close();
  });

  it("stops cleanly when Tirion asks a question (fail-on-ask)", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, { mode: "ask" });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix).toMatchObject({ status: "failed", tirionOutcome: "asked", tirionRuns: 1 });
    expect(fix?.failure).toMatch(/ask a question/);
    expect(listEvents(db, { type: "tirion_run_finished" })[0]?.data).toMatchObject({ ok: false });
    expect(listEvents(db, { type: "fix_failed" })[0]?.data).toMatchObject({ stage: "tirion" });
    expect(listSteps(db, fix?.id ?? 0).some((s) => s.kind === "judge")).toBe(false);
    expect(h.github.prs).toHaveLength(0);
    db.close();
  });

  it("stops cleanly when Tirion times out", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, {
      mode: "hang",
      config: { timeoutSeconds: 1 },
      graceSeconds: 0,
    });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix).toMatchObject({ status: "failed", tirionOutcome: "timed_out" });
    expect(fix?.failure).toMatch(/ran out of time/);
    db.close();
  }, 20_000);

  it("records Vortex as inactive and carries on", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const github = new FakeGitHub();
    github.checks = [{ name: "build", state: "SUCCESS", bucket: "pass" }];
    const h = fixerHarness(db, fixture, { vortex: "missing", github });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix?.vortex).toMatch(/^inactive/);
    expect(fix?.status).toBe("pr_open");
    expect(fix?.qualityGate).toMatch(/^not configured/);
    db.close();
  });

  it("respects the nightly cap on Tirion runs", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, { config: { maxRunsPerNight: 0 } });
    await new FixerService(h.deps).drain();
    expect(listFixes(db)[0]).toMatchObject({ status: "skipped", tirionRuns: 0 });
    db.close();
  });

  // A crash: the external effect happens, then the process dies before recording "done". The
  // abandoned run never returns; a fresh service (a restarted process) resumes from the checkpoint.
  const crashPoints: { name: string; matches: (r: ExecRecord) => boolean }[] = [
    {
      name: "worktree",
      matches: (r) => r.command === "git" && r.args[0] === "worktree" && r.args[1] === "add",
    },
    { name: "commit", matches: (r) => r.command === "git" && r.args.includes("commit") },
    { name: "push", matches: (r) => r.command === "git" && r.args[0] === "push" },
    { name: "pull request", matches: (r) => r.command === "gh" && r.args[1] === "create" },
  ];

  for (const point of crashPoints) {
    it(`does nothing twice after a crash at the ${point.name} step`, async () => {
      const { db } = testDb();
      const fixture = await gitFixture();
      await passwordGuessingIncident(db);
      const github = new FakeGitHub();
      const records: ExecRecord[] = [];
      // The durable tool journal outlives the "crashed" process, as its file would.
      const journal = lazyJournalStore(":memory:");
      const first = fixerHarness(db, fixture, { github, records, journal });
      const crash = { happened: false };
      // Does the effect, then "dies": the call never returns, so "done" is never recorded.
      const dyingExec: Exec = async (command, args, options) => {
        const result = await first.deps.exec(command, args, options);
        if (!crash.happened && point.matches({ command, args, cwd: options.cwd })) {
          crash.happened = true;
          return never();
        }
        return result;
      };
      const crashing: FixerDeps = {
        ...first.deps,
        git: new Git(dyingExec, process.env),
        github: new GitHub(dyingExec, process.env),
      };
      void new FixerService(crashing).tick();
      await waitFor(() => crash.happened);

      const second = fixerHarness(db, fixture, {
        github,
        records,
        journal,
        lease: restartedProcess(),
      });
      await new FixerService({ ...second.deps, lockOwnerAlive: () => false }).drain();

      const [fix] = listFixes(db);
      expect(fix?.status).toBe("pr_open");
      expect(github.prs).toHaveLength(1);
      expect(
        records.filter(
          (r) => r.command === "git" && r.args[0] === "push" && r.args[2]?.includes("fix/"),
        ),
      ).toHaveLength(1);
      expect(records.filter((r) => r.command === "gh" && r.args[1] === "create")).toHaveLength(1);
      expect((await commitsOn(fixture, fix?.branch ?? "")).split("\n")).toHaveLength(1);
      expect(fix?.tirionRuns).toBe(1);
      expect(second.logs).toContain("fix workflow picked up again");
      // The step was cut off mid-call: the journal failed closed and it ran again safely.
      expect(listEvents(db, { type: "workflow_step_indeterminate" })[0]?.data).toMatchObject({
        workflow: "fix",
      });
      expect(listEvents(db, { type: "incident_resumed" })[0]?.data).toMatchObject({
        workflow: "fix",
      });
      expect(listEvents(db, { type: "pr_opened" })).toHaveLength(1);
      expect(getWorkflow(db, fix?.incidentId ?? 0, FIX_WORKFLOW)?.status).toBe("finished");
      expectNoMerge(records);
      await journal.close();
      db.close();
    }, 30_000);
  }

  it("re-runs Tirion on the same worktree and session after a crash mid-run, never twice at once", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const github = new FakeGitHub();
    const journal = lazyJournalStore(":memory:");
    const first = fixerHarness(db, fixture, { github, journal });
    let started = 0;
    const crashing: FixerDeps = {
      ...first.deps,
      runTirion: async (options, input) => {
        started += 1;
        await runTirion(options, input);
        return never();
      },
    };
    void new FixerService(crashing).tick();
    while (started === 0) await new Promise((resolve) => setTimeout(resolve, 20));

    // Another run while the first (this live process) holds the incident's lease is refused.
    const blocked = fixerHarness(db, fixture, { github, journal });
    await new FixerService(blocked.deps).drain();
    expect(blocked.logs).toContain("fix workflow finished");
    expect(github.prs).toHaveLength(0);

    // After the "crash" the lock's owner counts as gone: the run resumes the same session.
    const second = fixerHarness(db, fixture, { github, journal, lease: restartedProcess() });
    await new FixerService({ ...second.deps, lockOwnerAlive: () => false }).drain();
    const [fix] = listFixes(db);
    expect(fix).toMatchObject({ status: "pr_open", tirionRuns: 1 });
    const step = listSteps(db, fix?.id ?? 0).find((s) => s.key === "tirion-1");
    expect(step?.detail).toMatchObject({ resumed: true, outcome: "succeeded" });
    const sessions = readFileSync(fixture.tirionLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { args: string[] })
      .filter((c) => c.args.includes("--prompt"))
      .map((c) => c.args[c.args.indexOf("--session-id") + 1]);
    expect(new Set(sessions).size).toBe(1);
    expect(github.prs).toHaveLength(1);
    await journal.close();
    db.close();
  }, 30_000);
});
