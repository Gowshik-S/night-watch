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

1. The project's tests pass.
2. The traffic that caused the incident, replayed against the fixed code, is now stopped.
3. A recorded student rush, replayed against the fixed code, still gets through.
4. The SonarQube quality gate passes on the branch.

Then it opens a pull request with the evidence. It **never merges**. If any check fails, it gives Tirion the failure once more (a small, fixed number of tries), then gives up and puts it in the morning report.

## Known weak spots in the demo shop (intentional, for the Fixer)

These are real gaps in the demo shop as it was first written. They are left in on purpose so an attack can reveal them and the Fixer has something honest to fix; no fake bug was planted beyond them. The Fixer only works on these three (`agents/src/fixer/weak-spots.ts`).

| Weak spot | Where | What an attack shows | Commander signal |
|---|---|---|---|
| No failed-login lockout | `POST /auth/login` (`demo-shop/src/routes.ts`, `users.ts`) | Every guess gets a 401 for as long as the caller keeps trying: no per-account or per-visitor limit on failed logins | `password_guessing` |
| No per-visitor limit on sign-ups | `POST /auth/register` (`demo-shop/src/routes.ts`) | One visitor can create accounts without limit (the store only drops the oldest when full) | `unlimited_endpoint_flood` on `/auth/register` |
| No per-visitor upload quota | `POST /upload` (`demo-shop/src/routes.ts`, `config.ts`) | Files right up to the size limit are accepted as often as a visitor sends them; only a global concurrency cap exists | `unlimited_endpoint_flood` on `/upload` |

The shop's protections that do exist (global caps on concurrent uploads and password hashes, request timeouts, body limits) stay as they are.

## How it is built

- `agents/src/fixer/`: one Omega workflow per fix (`prepare -> fix -> judge -> pr -> sonar -> output`), run under phase 4's crash safety by the same durable runner as the incident workflows (`agents/src/workflow/durable.ts`): checkpoints saved to SQLite (`fix_workflow_checkpoints`, migration 7) in the awaited event handler, Omega's durable tool journal (run ids `nw-fix-<incident>-run-<n>`, the same journal file as the incident workflows), a lease per incident (`fix_workflow_leases`) and drain at shutdown. `prepare`, `fix` and `pr` have external effects and are not marked idempotent: after a kill inside one, the journal fails closed, `workflow_step_indeterminate` is recorded and the step runs again under a fresh journal run id, checking its `fix_steps` records and the real world first. After a restart the fix is resumed from its last checkpoint ("fix workflow picked up again", `incident_resumed` with `workflow: "fix"`), and an unclean stop records `process_stopped_detected` for it.
- Events for the dashboard: `fix_started` (`branch`, `run_id`), `tirion_run_finished` (`ok`, `summary`), `judge_check` (`check`, `passed`, `detail`) per check, `pr_opened` (`url`, `number`, `branch`), `sonar_gate` (`status`: passed, failed or pending; a gate that is not configured is pending with `configured: false`) and `fix_failed` (`reason`, `stage`: tirion, judge or pr, and `status`: failed, rejected or skipped). `fix_queued` and `fix_step_*` are the audit trail. A `request_fix` decision still comes with a `slow_down` on its targets (policy rule `fix_with_slow_down`).
- Tirion runs through Omega's `CommandSubagentRunner` with a shell subagent profile in a `LocalSandbox` (`inheritEnv: false`, explicit `timeoutMs` = Tirion's timeout + 60 s, env only `PATH`, `HOME`, `TIRION_*`). Each incident uses one Tirion session id (`nw-incident-<id>`, `--session-id ... --resume-existing`), so a run killed mid-way reopens the same session; a PID lock file stops two runs on one incident.
- SQLite migration 6 adds `fixes` (one per incident, one branch per incident) and `fix_steps` (every external effect recorded `starting`, then `done` or `failed`). Before redoing a step the real world is checked: existing worktree, commit already on the branch, remote branch already at that commit, existing pull request for the branch.
- The Judge's checks run with no secrets in their environment. The worktree gets the main checkout's `node_modules` by links (`npm ci` only if there is none). The replays start the worktree's built demo shop on port 0.
- The quality gate is read from the PR check named `NW_SONAR_CHECK`; without one it is recorded as "not configured". Nothing calls a merge.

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
