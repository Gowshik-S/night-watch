# Phase 6: Fixer and Judge

## Goal

When an attack targets a real weak spot, Tirion writes a fix and a test, the Judge checks it, and a pull request waits for my approval. Nothing merges by itself.

## Why it matters

This is the page's **"Best"** level: Omega agents hand every code change to Tirion, and nothing gets merged until SonarQube passes it. It earns the 20 "together" points and decides ties.

## How it works

### Fixer (Tirion, run from the agents)

1. Commander chose `request_fix` because an attack hit a real weak spot, such as no rate limit on `/auth/register`.
2. The Fixer creates a branch for that incident (reused if it exists).
3. The Fixer runs Tirion headless with a prompt that describes the weak spot and the evidence:
   ```bash
   tirion --prompt "<task>" --format result-json --prompt-permission-mode fail-on-ask --timeout 900
   ```
   - `--format result-json` gives a JSON result with the answer, outcome, session ID and cost.
   - `--prompt-permission-mode fail-on-ask` makes it stop instead of waiting for a person, which matters during the unattended run.
   - `--timeout` caps the run.
4. Tirion's SonarQube connection (Vortex) checks the files it changed and fixes what it finds.

For an unattended machine, Vortex reads `TIRION_VORTEX_TOKEN`, `TIRION_VORTEX_CLOUD`, `TIRION_VORTEX_ORGANIZATION` and `TIRION_VORTEX_PROJECT`. Run `tirion vortex status || exit 1` first so no model money is spent when Vortex isn't ready.

### Judge (plain code, no AI)

Accepts the fix only if all of these pass:

1. The project's checks pass: lint, typecheck and build for the whole repository, and the tests of the fix scope (`npx vitest run demo-shop --testTimeout=<T> --hookTimeout=<T>`, no coverage, T from `NW_JUDGE_TEST_TIMEOUT_MS`, default 60000). A fix may only change `demo-shop/`, and on a small, busy server (2 vCPU running the whole stack) the full suite's process-starting tests outrun Vitest's 5 s default, so every fix would be rejected. The full suite still runs in CI on the pull request, and the Judge already waits for the "SonarQube quality gate" check, whose CI job runs the full `npm test` first, so a fix that breaks anything else still never passes. A failed check keeps Vitest's failed test names, error lines and summary first, then the end of the output without Node's warnings (about 6000 characters).
2. The traffic that caused the incident, replayed against the fixed code, is now stopped.
3. A recorded student rush, replayed against the fixed code, still gets through.
4. The SonarQube quality gate passes on the branch.

Then it opens a pull request with the evidence. It **never merges**. If any check fails, it gives Tirion the failure once more (a small, fixed number of tries), then gives up and puts it in the morning report.

## Known weak spots in the demo shop (intentional, for the Fixer)

These are real gaps in the demo shop as it was first written. They are left in on purpose so an attack can reveal them and the Fixer has something honest to fix; no fake bug was planted beyond them. The Fixer only works on these three (`agents/src/fixer/weak-spots.ts`).

| Weak spot | Where | What an attack shows | Commander signal |
|---|---|---|---|
| No failed-login lockout (fixed by Tirion in [pull request #4](https://github.com/Gowshik-S/night-watch/pull/4), merged 23 December) | `POST /auth/login` (`demo-shop/src/routes.ts`, `users.ts`) | Every guess gets a 401 for as long as the caller keeps trying: no per-account or per-visitor limit on failed logins | `password_guessing` |
| No per-visitor limit on sign-ups | `POST /auth/register` (`demo-shop/src/routes.ts`) | One visitor can create accounts without limit (the store only drops the oldest when full) | `unlimited_endpoint_flood` on `/auth/register` |
| No per-visitor upload quota | `POST /upload` (`demo-shop/src/routes.ts`, `config.ts`) | Files right up to the size limit are accepted as often as a visitor sends them; only a global concurrency cap exists | `unlimited_endpoint_flood` on `/upload` |

The shop's protections that do exist (global caps on concurrent uploads and password hashes, request timeouts, body limits) stay as they are.

## How it is built

- `agents/src/fixer/`: one Omega workflow per fix (`prepare -> fix -> judge -> pr -> sonar -> output`), run under phase 4's crash safety by the same durable runner as the incident workflows (`agents/src/workflow/durable.ts`): checkpoints saved to SQLite (`fix_workflow_checkpoints`, migration 7) in the awaited event handler, Omega's durable tool journal (run ids `nw-fix-<incident>-run-<n>`, the same journal file as the incident workflows), a lease per incident (`fix_workflow_leases`) and drain at shutdown. `prepare`, `fix`, `judge` (it may start Tirion's retry, commits a snapshot and adds a worktree) and `pr` have external effects and are not marked idempotent: after a kill inside one, the journal fails closed, `workflow_step_indeterminate` is recorded and the step runs again under a fresh journal run id, checking its `fix_steps` records and the real world first. After a restart the fix is resumed from its last checkpoint ("fix workflow picked up again", `incident_resumed` with `workflow: "fix"`), and an unclean stop records `process_stopped_detected` for it.
- Events for the dashboard: `fix_started` (`branch`, `run_id`; only when Tirion's first process really starts, after the caps, the lock and Vortex allow it, so a fix skipped before that has only its `fix_failed`), `tirion_run_finished` (`ok`, `summary`), `judge_check` (`check`, `passed`, `detail`) per check, `pr_opened` (`url`, `number`, `branch`), `sonar_gate` (`status`: passed, failed or pending; a gate that is not configured is pending with `configured: false`; a check whose CI job failed at a step before the scan is failed with `ci_failed_step`, because the gate never ran) and `fix_failed` (`reason`, `stage`: tirion, judge, pr or sonar, and `status`: failed, rejected or skipped). A failed quality gate ends the fix `failed` with stage `sonar` (the pull request stays open for a person); so does a CI step that failed before the scan, recorded as "CI checks failed before the SonarQube scan: <step>", never as a failed quality gate. `fix_queued` and `fix_step_*` are the audit trail. A `request_fix` decision still comes with a `slow_down` on its targets (policy rule `fix_with_slow_down`).
- Names: migration 11 stores one random id per database (`instance`). Branches are `fix/nw-<id>-incident-<n>`, worktrees `<NW_FIXES_DIR>/<id>-<n>` and Tirion sessions `nw-<id>-incident-<n>`, so another database never picks up this one's branch or session. An existing branch or worktree is reused only when a `fix_steps` record says Night Watch made it; a `done` worktree record is checked against the real folder (and the worktree made again from its branch when it is gone). Worktrees of finished fixes are removed (branches stay).
- Tirion runs through Omega's `CommandSubagentRunner` with a shell subagent profile in a `LocalSandbox` (`inheritEnv: false`, explicit `timeoutMs` = Tirion's timeout + 60 s, env only `PATH`, `HOME`, `TIRION_*`). Each fix uses one Tirion session id (`--session-id ... --resume-existing`), so a run killed mid-way reopens the same session.
- Never two Tirion runs on one incident: LocalSandbox starts Tirion as the leader of its own process group, so it outlives a Night Watch killed with `kill -9`. Its group id is written to the lock file (`<NW_FIXES_DIR>/.locks/`) and the `tirion-<n>` step record as soon as it starts. Before every step that touches the fix, a group left by a process that is gone is checked (`kill(-pgid, 0)`) and stopped (SIGTERM, then SIGKILL) before anything else; a lock whose owner is alive refuses the run. At shutdown the drain signal stops Tirion's whole group, the run stays `starting` (not failed) and resumes in the same session after restart; the quality-gate wait also ends at shutdown and resumes later.
- Caps: every Tirion process counts against `NW_FIXER_MAX_RUNS` (per night) and `1 + NW_FIXER_RETRIES` (per incident), runs resumed after a crash or shutdown included. A run recorded as failed before a crash ends the fix instead of running again.
- When `tirion vortex status` fails, the fix is recorded `skipped` (stage `tirion`) and Tirion does not run, unless `NW_FIXER_REQUIRE_VORTEX=false`.
- SQLite migration 6 adds `fixes` (one per incident, one branch per incident) and `fix_steps` (every external effect recorded `starting`, then `done` or `failed`). Before redoing a step the real world is checked: existing worktree, commit already on the branch, remote branch already at that commit, Night Watch's own open pull request (from this repository, not a fork, at the pushed commit).
- git and gh: git gets only `PATH`, `HOME`, `SSH_AUTH_SOCK`, the temp folder and the commit identity (`GIT_AUTHOR_*`, `GIT_COMMITTER_*`); gh only `PATH`, `HOME` and `GH_TOKEN`/`GITHUB_TOKEN`. Every git command runs with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`. The remote's URL is read once at start-up and every push goes to exactly that URL; every gh call carries `--repo` (from `NW_GITHUB_REPO` or the remote's URL). `git`, `gh` and `tirion` are resolved to absolute paths once at start-up (`agents/src/fixer/binaries.ts`: the fixed system folders first, then the absolute, not world-writable `PATH` entries), and every child's `PATH` is rebuilt from the fixed system folders plus the folders of those programs and of Node.js, never inherited; the Fixer stays off when one is missing. git's settings (the shared `config` and every `config.worktree`) are hashed when the fix's worktree is made; a change during a Tirion run fails the fix, and a change before publishing stops it.
- The Judge judges exactly what would be committed: everything in the worktree becomes a commit on no branch, which is checked out clean and detached (`git worktree add --detach`) with its own dependencies, so no ignored or uncommitted file influences the result. The scope check uses `git status --porcelain -z --no-renames` and `git diff --no-renames` (a rename shows both paths) and refuses git-ignored files the fix left in `demo-shop/` (build output aside). Right before committing, the scope is checked again and the staged tree must equal the judged one.
- Dependencies: each worktree and Judge checkout gets its own `node_modules`, a copy-on-write clone of the main checkout's (`cp -c` on APFS, `--reflink=auto` elsewhere, else a real copy; `npm ci` only if there is none), never links, so code there cannot change the real dependencies. The Judge's checks run with a scrubbed environment and `HOME` pointed at a throwaway folder.
- Time limits: every command (Judge checks, git, gh) runs in its own process group, and a timeout or the Judge's one overall deadline kills the whole group; a result settles when the program exits (plus a short grace for its output) or shortly after the kill, never waiting on pipes a leftover child holds open. The demo shop the replays start is stopped with SIGTERM and then SIGKILL to its group. Each replay request has its own timeout.
- The replays use new random visitor ids, documentation-range addresses and browser user agents on every Judge run (attack and rush), never constants or the recording's ids, which Tirion can read.
- The quality gate is read from the checks of the pull request (by number) named `NW_SONAR_CHECK`; without one it is recorded as "not configured". Nothing calls a merge.

### The quality gate check

The Judge expects a pull-request check named exactly **`SonarQube quality gate`** (the default of `NW_SONAR_CHECK`, matched without regard to case). It is the `sonarqube` job in `.github/workflows/ci.yml`, which runs on every push to `main` and every `pull_request` event (a fix branch is checked once, through its pull request: the free SonarQube Cloud plan analyses only `main` and pull requests), so the Fixer's pull requests get a result:

- It scans with `-Dsonar.qualitygate.wait=true -Dsonar.qualitygate.timeout=300`, so the job (and the check) fails when SonarQube Cloud's quality gate fails or is not computed within 300 seconds. On a pull request the gate is the one for the pull request's new code.
- Without `SONAR_TOKEN` (a fork's pull request, or a repository without SonarQube Cloud) the job is skipped and the check shows as skipped. The Judge records a skipped check as "not configured", never as passed.
- The check is read with `gh pr checks <number> --json name,state,bucket,link`: `pass` is passed; `fail`, `cancel` and similar are failed; `skipping` is not configured; anything else is still pending.
- If the SonarQube Cloud GitHub app also posts its own check (`SonarCloud Code Analysis`), `NW_SONAR_CHECK` can name that one instead.

### Remaining risk

Tirion runs as your user with full filesystem access: `LocalSandbox` limits its environment and working folder, not what it can read or write. It could read files outside the worktree (your `.env`, SSH keys, other checkouts) or change them. The checks above catch changes to git's settings, to files outside `demo-shop/` in the fix, and to its dependencies, but not everything a determined program could do. For night runs, keep `.env` outside the repository (`NW_ENV_FILE=/path/to/night.env npm run night`; `scripts/night.sh` warns when it is inside), give the machine's GitHub token only the rights to push branches and open pull requests, and review every pull request before merging.

## Steps

1. Pick two or three real weak spots in the demo shop that an attack can reveal (for example a missing login limit).
2. Ask Tirion to build the Fixer step that runs Tirion headless, and the Judge step.
3. Run the `password-guessing` pattern and follow it through to a pull request.

## Done when

- [ ] An attack leads to a branch, a Tirion fix, passing checks and an open pull request
- [ ] A bad fix (one that blocks the student rush) is rejected by the Judge
- [ ] Nothing is merged automatically
- [ ] The Fixer stops cleanly if Tirion asks a question or times out
- [ ] The quality gate passes

## Starter prompt for Tirion

> Build the Fixer and Judge steps for Night Watch. Fixer creates or reuses a branch per incident and runs `tirion --prompt` with --format result-json, --prompt-permission-mode fail-on-ask and --timeout, giving it the weak spot and evidence. It checks `tirion vortex status` first. Judge is plain code: it runs the tests, replays the incident's traffic (must now be stopped), replays a recorded student rush (must still pass), and checks the SonarQube quality gate on the branch. If all pass, it opens a pull request with the evidence and never merges. On failure it retries a fixed number of times, then records the failure for the morning report. Follow examples/cookbook/52-supervise-cli-subagents for running a coding agent's CLI as a worker. Keep the SonarQube checks passing.

## Watch out for

- Give Tirion only the demo shop's folder to work in, never secrets.
- Cap Tirion runs per night to control cost.
- The weak spots must be honest. If any are planted for the demo, say so in the README.
