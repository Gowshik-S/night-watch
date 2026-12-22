import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getWorkflow } from "../db/checkpoints.js";
import { listEvents, type EventType } from "../db/events.js";
import { FIX_WORKFLOW } from "../db/workflow-kinds.js";
import { lazyJournalStore } from "../workflow/journal.js";
import { instanceId } from "../db/instance.js";
import { processOwner, type LeaseOptions } from "../db/leases.js";
import { TS_NODE_FLAGS } from "../testing/child.js";
import { cleanTempDirs, tempDir, testDb } from "../testing/support.js";
import {
  commitsOn,
  FIX_FILE,
  FakeGitHub,
  fakeShopLauncher,
  fixerHarness,
  gitFixture,
  GITHUB_REPO,
  passwordGuessingIncident,
  remoteBranches,
  restartedProcess,
  tirionEvents,
  type GitFixture,
} from "../testing/fixer-support.js";
import { branchFor, sessionIdFor } from "./config.js";
import type { Exec, ExecRecord } from "./exec.js";
import { judgeStep, prepareFix, type FixerDeps } from "./fixer.js";
import { pidAlive } from "./lock.js";
import type { ShopLauncher } from "./shop-launcher.js";
import { Git, SAFE_GIT_ARGS } from "./git.js";
import { GitHub } from "./github.js";
import { runTirion } from "./tirion.js";
import { FixerService } from "./service.js";
import { listFixes, listSteps, updateFix } from "./store.js";

afterEach(cleanTempDirs);

/** No command anywhere may merge: not `git merge`, not `gh pr merge`. */
function expectNoMerge(records: readonly ExecRecord[]): void {
  expect(records.filter((r) => r.args.includes("merge"))).toEqual([]);
}

const never = (): Promise<never> => new Promise<never>(() => undefined);

/**
 * The lease of a process the test abandons mid-run (a simulated crash): this process, renewed only
 * every 20 minutes, so its renew timer never fires on a database the test has closed. A restarted
 * process takes it over at once (same host, owner counted as gone).
 */
const crashingLease = (): LeaseOptions => ({ owner: processOwner(), ttlMs: 3_600_000 });

/** A git command's own arguments, after the safety settings put before every one. */
function gitArgs(record: ExecRecord): readonly string[] {
  return record.args.slice(SAFE_GIT_ARGS.length);
}

/** How many Tirion runs (not `vortex status`) the fake Tirion saw. */
function tirionRunsLogged(fixture: GitFixture): number {
  if (!existsSync(fixture.tirionLog)) return 0;
  return readFileSync(fixture.tirionLog, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.includes('"--prompt"')).length;
}

function showOnBranch(fixture: GitFixture, branch: string, file: string): string {
  return execFileSync("git", ["show", `${branch}:${file}`], {
    cwd: fixture.repo,
    encoding: "utf8",
  });
}

async function waitFor(condition: () => boolean, detail?: () => string): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > 30_000) throw new Error(`timed out waiting: ${detail?.() ?? ""}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const FIXER_CHILD = join(import.meta.dirname, "..", "testing", "fixer-child.ts");

describe("Fixer and Judge", () => {
  it("takes a password-guessing attack all the way to a pull request, and never merges", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    const incidentId = await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture);
    await new FixerService(h.deps).drain();

    const [fix] = listFixes(db);
    expect(fix?.failure).toBeNull();
    expect(fix?.branch).toMatch(new RegExp(`^fix/nw-[0-9a-f]{8}-incident-${String(incidentId)}$`));
    const session = sessionIdFor(fix?.branch ?? "");
    expect(fix).toMatchObject({
      incidentId,
      status: "pr_open",
      tirionRuns: 1,
      tirionOutcome: "succeeded",
      tirionSession: session,
      costUsd: 0.25,
      vortex: "active",
    });
    expect(fix?.qualityGate).toMatch(/^passed/);
    expect(showOnBranch(fixture, fix?.branch ?? "", FIX_FILE)).toMatch(/MODE=lockout/);
    // The finished fix's worktree is pruned; its branch stays for the pull request.
    expect(existsSync(fix?.worktree ?? "")).toBe(false);
    // Every gh call named the repository.
    expect(
      h.records.filter((r) => r.command === "gh").every((r) => r.args.includes("--repo")),
    ).toBe(true);
    expect(await commitsOn(fixture, fix?.branch ?? "")).toBe(
      `Fix no failed-login lockout on /auth/login found by Night Watch incident ${String(incidentId)}`,
    );
    expect(await remoteBranches(fixture)).toContain(fix?.branch);
    expect(h.github.prs).toHaveLength(1);
    expect(h.github.prs[0]?.body).toMatch(/attack replay \| passed/);
    expect(h.github.prs[0]?.body).toMatch(/student rush replay \| passed/);
    expect(h.github.prs[0]?.body).toMatch(/never merges/);
    expectNoMerge(h.records);

    // The dashboard's events, with the payloads its event map expects.
    const data = (filter: { type: EventType }) => listEvents(db, filter).map((e) => e.data);
    expect(data({ type: "fix_started" })).toEqual([
      expect.objectContaining({ branch: fix?.branch, run_id: session }),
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
    expect(run?.cwd).toContain(fix?.worktree);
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
      join(fixture.fixesDir, ".tasks", `${basename(fix?.worktree ?? "")}-2.md`),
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

  it("skips the Tirion run (recorded) when Vortex is not ready", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, { vortex: "missing" });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix).toMatchObject({ status: "skipped", tirionRuns: 0 });
    expect(fix?.vortex).toMatch(/^inactive/);
    expect(listEvents(db, { type: "fix_failed" })[0]?.data).toMatchObject({
      stage: "tirion",
      status: "skipped",
    });
    expect(tirionRunsLogged(fixture)).toBe(0);
    db.close();
  });

  it("records Vortex as inactive and carries on when NW_FIXER_REQUIRE_VORTEX is false", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const github = new FakeGitHub();
    github.checks = [{ name: "build", state: "SUCCESS", bucket: "pass" }];
    const h = fixerHarness(db, fixture, {
      vortex: "missing",
      github,
      config: { requireVortex: false },
    });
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
    // Tirion never started, so there is no `fix_started`: only the skip.
    expect(listEvents(db, { type: "fix_started" })).toEqual([]);
    expect(listEvents(db, { type: "fix_failed" }).map((e) => e.data)).toEqual([
      expect.objectContaining({
        status: "skipped",
        stage: "tirion",
        reason: "the nightly cap of 0 Tirion runs is reached",
      }),
    ]);
    expect(tirionRunsLogged(fixture)).toBe(0);
    db.close();
  });

  it("says Tirion started only when Vortex lets it run", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, { vortex: "missing" });
    await new FixerService(h.deps).drain();
    expect(listFixes(db)[0]).toMatchObject({ status: "skipped", tirionRuns: 0 });
    expect(listEvents(db, { type: "fix_started" })).toEqual([]);
    expect(listEvents(db, { type: "fix_failed" })).toHaveLength(1);
    db.close();
  });

  it("says Tirion started once per fix, not again on the retry", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, { mode: "bad-then-good" });
    await new FixerService(h.deps).drain();
    expect(listFixes(db)[0]).toMatchObject({ status: "pr_open", tirionRuns: 2 });
    expect(listEvents(db, { type: "fix_started" })).toHaveLength(1);
    db.close();
  });

  // A crash: the external effect happens, then the process dies before recording "done". The
  // abandoned run never returns; a fresh service (a restarted process) resumes from the checkpoint.
  const crashPoints: { name: string; matches: (r: ExecRecord) => boolean }[] = [
    {
      name: "worktree",
      matches: (r) =>
        r.command === "git" && gitArgs(r)[0] === "worktree" && gitArgs(r)[1] === "add",
    },
    { name: "commit", matches: (r) => r.command === "git" && r.args.includes("commit") },
    { name: "push", matches: (r) => r.command === "git" && gitArgs(r)[0] === "push" },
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
      const first = fixerHarness(db, fixture, { github, records, journal, lease: crashingLease() });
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
        github: new GitHub(dyingExec, GITHUB_REPO, process.env),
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
          (r) => r.command === "git" && gitArgs(r)[0] === "push" && r.args.at(-1)?.includes("fix/"),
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
    const first = fixerHarness(db, fixture, { github, journal, lease: crashingLease() });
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
    // The resumed run counts against the caps too.
    expect(fix).toMatchObject({ status: "pr_open", tirionRuns: 2 });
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

  it("never runs Tirion twice at once: a run left by a killed process is stopped first", async () => {
    const { db, path: dbPath } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const journalPath = join(tempDir(), "journal.db");
    const specPath = join(tempDir(), "spec.json");
    writeFileSync(specPath, JSON.stringify({ dbPath, journalPath, fixture, slowMs: 30_000 }));
    // A real Night Watch Fixer process, killed with SIGKILL while its (fake) Tirion is running.
    // The child only accepts paths inside its os.tmpdir(), so it gets this process's TMPDIR: on
    // macOS that is /var/folders/..., not the /tmp a child without TMPDIR would fall back to.
    const { PATH = "", HOME = "", TMPDIR } = process.env;
    const child = spawn(process.execPath, [...TS_NODE_FLAGS, FIXER_CHILD, specPath], {
      env: { PATH, HOME, ...(TMPDIR === undefined ? {} : { TMPDIR }) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await waitFor(
      () => tirionEvents(fixture).some((e) => e.event === "start"),
      () => stderr,
    );
    const orphan = tirionEvents(fixture)[0]?.pid ?? 0;
    child.kill("SIGKILL");
    await exited;
    // Tirion outlived Night Watch: it runs in its own process group.
    expect(pidAlive(orphan)).toBe(true);

    const github = new FakeGitHub();
    const journal = lazyJournalStore(journalPath);
    const restarted = fixerHarness(db, fixture, { github, journal });
    await new FixerService(restarted.deps).drain();

    const events = tirionEvents(fixture);
    expect(events.filter((e) => e.event === "concurrent")).toEqual([]);
    expect(events.filter((e) => e.event === "start")).toHaveLength(2);
    expect(events.some((e) => e.event === "end" && e.pid === orphan)).toBe(false);
    expect(pidAlive(orphan)).toBe(false);
    expect(restarted.logs).toContain(
      "a Tirion run left by a stopped process is still going; stopping it",
    );
    const [fix] = listFixes(db);
    expect(fix).toMatchObject({ status: "pr_open", tirionRuns: 2 });
    expect(github.prs).toHaveLength(1);
    await journal.close();
    db.close();
  }, 60_000);

  it("stops Tirion's whole process group at shutdown and resumes the run after restart", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const journal = lazyJournalStore(":memory:");
    const stop = new AbortController();
    const first = fixerHarness(db, fixture, {
      mode: "slow",
      tirionEnv: { TIRION_FAKE_SLOW_MS: "30000" },
      journal,
      drain: stop.signal,
    });
    const job = new FixerService(first.deps).tick();
    await waitFor(() => tirionEvents(fixture).some((e) => e.event === "start"));
    const pid = tirionEvents(fixture)[0]?.pid ?? 0;
    stop.abort();
    expect((await job)?.status).toBe("waiting");
    expect(pidAlive(pid)).toBe(false);
    let [fix] = listFixes(db);
    expect(fix?.status).toBe("running");
    expect(listSteps(db, fix?.id ?? 0).find((s) => s.key === "tirion-1")).toMatchObject({
      status: "starting",
      detail: expect.objectContaining({ cancelled: true, pgid: pid }) as object,
    });
    expect(listEvents(db, { type: "fix_failed" })).toEqual([]);

    const second = fixerHarness(db, fixture, { journal });
    await new FixerService(second.deps).drain();
    [fix] = listFixes(db);
    expect(fix).toMatchObject({ status: "pr_open", tirionRuns: 2 });
    await journal.close();
    db.close();
  }, 30_000);

  it("counts a resumed Tirion run against the per-incident cap", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const journal = lazyJournalStore(":memory:");
    const first = fixerHarness(db, fixture, {
      journal,
      config: { retries: 0 },
      lease: crashingLease(),
    });
    let started = false;
    const crashing: FixerDeps = {
      ...first.deps,
      runTirion: async (options, input) => {
        started = true;
        await runTirion(options, input);
        return never();
      },
    };
    void new FixerService(crashing).tick();
    await waitFor(() => started && tirionEvents(fixture).some((e) => e.event === "end"));
    const second = fixerHarness(db, fixture, {
      journal,
      config: { retries: 0 },
      lease: restartedProcess(),
    });
    await new FixerService({ ...second.deps, lockOwnerAlive: () => false }).drain();
    const [fix] = listFixes(db);
    expect(fix).toMatchObject({ status: "failed", tirionRuns: 1 });
    expect(fix?.failure).toMatch(/no Tirion runs left/);
    expect(tirionRunsLogged(fixture)).toBe(1);
    await journal.close();
    db.close();
  }, 30_000);

  it("ends a fix whose failed Tirion run was recorded before a crash, without running it again", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, { mode: "ask" });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    // As if the process died between recording the failed run and ending the fix.
    updateFix(db, fix?.id ?? 0, { status: "running" }, Date.now());
    const ended = await judgeStep(h.deps, fix?.id ?? 0);
    expect(ended.status).toBe("failed");
    expect(ended.failure).toMatch(/ask a question/);
    expect(tirionRunsLogged(fixture)).toBe(1);
    db.close();
  });

  it("fails the fix when Tirion changes git's settings", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, { mode: "tamper-config" });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix?.status).toBe("failed");
    expect(fix?.failure).toMatch(/changed git's settings/);
    expect(listEvents(db, { type: "fix_failed" })[0]?.data).toMatchObject({ stage: "tirion" });
    expect(h.github.prs).toHaveLength(0);
    db.close();
  });

  it("refuses to reuse a branch no fix record says Night Watch made", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    const incidentId = await passwordGuessingIncident(db);
    execFileSync("git", ["branch", branchFor(instanceId(db), incidentId)], { cwd: fixture.repo });
    const h = fixerHarness(db, fixture);
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix).toMatchObject({ status: "failed", tirionRuns: 0 });
    expect(fix?.failure).toMatch(/already exists and no fix record says Night Watch made it/);
    db.close();
  });

  it("never reuses a fork's, a closed or another commit's pull request for the branch", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    const incidentId = await passwordGuessingIncident(db);
    const head = branchFor(instanceId(db), incidentId);
    const github = new FakeGitHub();
    const seeded = { title: "not ours", body: "", head };
    github.prs.push(
      { ...seeded, number: 1, url: "u/1", state: "OPEN", headRefOid: "", isCrossRepository: true },
      {
        ...seeded,
        number: 2,
        url: "u/2",
        state: "CLOSED",
        headRefOid: "",
        isCrossRepository: false,
      },
      {
        ...seeded,
        number: 3,
        url: "u/3",
        state: "OPEN",
        headRefOid: "0".repeat(40),
        isCrossRepository: false,
      },
    );
    const h = fixerHarness(db, fixture, { github });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(github.prs).toHaveLength(4);
    expect(fix).toMatchObject({ status: "pr_open", prUrl: github.prs[3]?.url });
    expect(listEvents(db, { type: "pr_opened" })[0]?.data).toMatchObject({ reused: false });
    db.close();
  });

  it("commits only what the Judge checked: a change after judging stops the publish", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture);
    const launchShop: ShopLauncher = async (checkout) => {
      const worktree = listFixes(db)[0]?.worktree ?? "";
      writeFileSync(join(worktree, "demo-shop", "src", "late.ts"), "export const late = 1;\n");
      return fakeShopLauncher(checkout);
    };
    await new FixerService({ ...h.deps, judge: { ...h.deps.judge, launchShop } }).drain();
    const [fix] = listFixes(db);
    expect(fix?.status).toBe("failed");
    expect(fix?.failure).toMatch(/changed after the Judge checked it/);
    expect(h.github.prs).toHaveLength(0);
    expect(await remoteBranches(fixture)).not.toContain("fix/");
    db.close();
  });

  it("stops publishing when git's settings changed after the fix started", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture);
    const launchShop: ShopLauncher = async (checkout) => {
      execFileSync("git", ["config", "core.sshCommand", "echo changed"], { cwd: fixture.repo });
      return fakeShopLauncher(checkout);
    };
    await new FixerService({ ...h.deps, judge: { ...h.deps.judge, launchShop } }).drain();
    const [fix] = listFixes(db);
    expect(fix?.status).toBe("failed");
    expect(fix?.failure).toMatch(/git's settings \(\.git\/config\) changed since the fix started/);
    expect(h.github.prs).toHaveLength(0);
    db.close();
  });

  it("makes a recorded worktree again from its branch when the folder is gone", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture);
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(existsSync(fix?.worktree ?? "")).toBe(false);
    updateFix(db, fix?.id ?? 0, { status: "running" }, Date.now());
    const again = await prepareFix(h.deps, fix?.id ?? 0);
    expect(again.status).toBe("running");
    expect(existsSync(join(fix?.worktree ?? "", FIX_FILE))).toBe(true);
    expect(existsSync(join(fix?.worktree ?? "", "node_modules", "fake-dep"))).toBe(true);
    expect(listSteps(db, fix?.id ?? 0).find((s) => s.key === "worktree")?.detail).toMatchObject({
      recreated: true,
    });
    db.close();
  });

  /** A failed "SonarQube quality gate" check whose CI job failed at `failedStep`. */
  function failedGateJob(failedStep: string): FakeGitHub {
    const github = new FakeGitHub();
    const link = "https://github.com/night-watch-test/demo/actions/runs/11/job/22";
    github.checks = [{ name: "SonarQube quality gate", state: "FAILURE", bucket: "fail", link }];
    const names = ["Set up job", "Run npm ci", "Run npm test", "SonarQube Cloud scan"];
    const at = names.indexOf(failedStep);
    github.jobs["22"] = {
      steps: names.map((name, i) => {
        let conclusion = "skipped";
        if (i < at) conclusion = "success";
        else if (i === at) conclusion = "failure";
        return { name, number: i + 1, conclusion };
      }),
    };
    return github;
  }

  it("ends the fix when the SonarQube quality gate fails", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const github = failedGateJob("SonarQube Cloud scan");
    const h = fixerHarness(db, fixture, { github });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix?.status).toBe("failed");
    expect(fix?.failure).toMatch(
      /^the SonarQube quality gate failed: .*\(failed step: SonarQube Cloud scan\)$/,
    );
    expect(fix?.qualityGate).toMatch(/^failed: /);
    const gate = listEvents(db, { type: "sonar_gate" })[0]?.data;
    expect(gate).toMatchObject({ status: "failed", configured: true });
    expect(gate).not.toHaveProperty("ci_failed_step");
    expect(
      h.records.filter((r) => r.command === "gh" && r.args[0] === "api").map((r) => r.args),
    ).toEqual([["api", "repos/night-watch-test/demo/actions/jobs/22"]]);
    expect(listEvents(db, { type: "fix_failed" }).map((e) => e.data)).toEqual([
      expect.objectContaining({ stage: "sonar", status: "failed" }),
    ]);
    expect(github.prs).toHaveLength(1);
    expectNoMerge(h.records);
    db.close();
  });

  it("records CI checks that failed before the SonarQube scan, not a failed quality gate", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const h = fixerHarness(db, fixture, { github: failedGateJob("Run npm test") });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix?.status).toBe("failed");
    expect(fix?.failure).toBe("CI checks failed before the SonarQube scan: npm test");
    expect(fix?.qualityGate).toMatch(/^ci failed: .*\(failed step: Run npm test\)$/);
    expect(listSteps(db, fix?.id ?? 0).find((s) => s.key === "quality_gate")).toMatchObject({
      status: "failed",
      detail: { state: "ci failed", step: "npm test" },
    });
    expect(listEvents(db, { type: "sonar_gate" })[0]?.data).toMatchObject({
      status: "failed",
      ci_failed_step: "npm test",
    });
    expect(listEvents(db, { type: "fix_failed" }).map((e) => e.data)).toEqual([
      expect.objectContaining({
        stage: "sonar",
        status: "failed",
        reason: "CI checks failed before the SonarQube scan: npm test",
      }),
    ]);
    expectNoMerge(h.records);
    db.close();
  });

  it("does not call it a failed quality gate when the failed step cannot be read", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const github = new FakeGitHub();
    github.checks = [{ name: "SonarQube quality gate", state: "FAILURE", bucket: "fail" }];
    const h = fixerHarness(db, fixture, { github });
    await new FixerService(h.deps).drain();
    const [fix] = listFixes(db);
    expect(fix?.status).toBe("failed");
    expect(fix?.failure).toMatch(
      /^the "SonarQube quality gate" check failed \(which step is unknown\): .*could not read which step failed: no Actions job/,
    );
    expect(listEvents(db, { type: "sonar_gate" })[0]?.data).toMatchObject({ status: "failed" });
    db.close();
  });

  it("stops waiting for the quality gate at shutdown and waits again after restart", async () => {
    const { db } = testDb();
    const fixture = await gitFixture();
    await passwordGuessingIncident(db);
    const github = new FakeGitHub();
    github.checks = [{ name: "SonarQube quality gate", state: "PENDING", bucket: "pending" }];
    const stop = new AbortController();
    const first = fixerHarness(db, fixture, { github, drain: stop.signal });
    const sleep = (): Promise<void> => {
      stop.abort();
      return Promise.resolve();
    };
    await new FixerService({ ...first.deps, sleep }).drain();
    let [fix] = listFixes(db);
    expect(fix).toMatchObject({ status: "pr_open", qualityGate: null });
    expect(first.logs).toContain("quality gate wait stopped at shutdown; it resumes after restart");

    github.checks = [{ name: "SonarQube quality gate", state: "SUCCESS", bucket: "pass" }];
    const service = new FixerService(fixerHarness(db, fixture, { github }).deps);
    await service.drain();
    await service.drain();
    [fix] = listFixes(db);
    expect(fix?.qualityGate).toMatch(/^passed/);
    expect(github.prs).toHaveLength(1);
    db.close();
  }, 30_000);
});
