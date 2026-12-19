# Phase 4: Crash safety

## Goal

If the program is killed in the middle of an incident, it starts again from the last finished step and does no finished work twice. This is the hackathon's **pull-the-plug test**, and judges try it themselves on top projects.

## How it works

- Each incident runs as an Omega **workflow**, with one step per agent: Sentinel, Analyst, Commander, Responder, then Fixer and Judge when needed.
- Omega saves a **checkpoint** to disk after every finished step.
- After a restart, the workflow reads its last checkpoint and continues from the next step.

## The catch to handle

In Omega's own crash example (recipe 39), the step that was **running** at the moment of the crash runs again after the restart. Finished steps don't. So every step that changes something must be safe to run twice:

| Step | How it stays safe |
|---|---|
| Responder applies a limit | Checks the action ID first; skips if already applied |
| Fixer starts Tirion | Uses one branch name per incident; reuses it if it exists |
| Judge opens a pull request | Checks for an open pull request for that incident first |
| Reporter writes the report | Overwrites the same file for that night |

Omega also warns when there is no durable tool journal. Read its "Pause inside a tool step" docs and either set one up or rely on the checks above.

## Steps

1. Wrap each incident in an Omega workflow with checkpoints saved to a folder on disk (recipe 39).
2. Add the "already done?" checks from the table above.
3. Write a test that kills the process mid-incident and restarts it.
4. Practise the test by hand: start an incident, close the terminal, start it again.

## Done when

- [ ] Killing the program during an incident and restarting it continues from the right step
- [ ] No limit, pull request or report is created twice
- [ ] The log clearly shows "stopped" and "picked up again from step X"
- [ ] An automated test covers the crash and resume
- [ ] The quality gate passes

## Starter prompt for Tirion

> Make each Night Watch incident an Omega workflow with one step per agent, saving checkpoints to disk after every step, following examples/cookbook/39-crash-safe-workflow and the "resume after a crash" docs. Make every step that changes something idempotent: Responder checks the action ID, Fixer reuses one branch per incident, Judge checks for an existing pull request, Reporter overwrites the night's report. Write a timestamped log line when the process stops and when it resumes, naming the step. Add an automated test that kills the process mid-incident with SIGKILL, restarts it and checks that no action ran twice. Keep the SonarQube checks passing.

## How it is implemented

**One workflow per incident, saved to SQLite.** `agents/src/workflow/runner.ts` runs
`input -> analyse -> decide -> respond -> output`, one step per superstep. Its awaited `onEvent`
handler writes every `workflow.checkpointed` event to the `workflow_checkpoints` table (migration 4)
in one `UPDATE`, before Omega starts the next step (Omega's "save checkpoints to your own store").
The table keeps the latest resumable checkpoint per incident with its run number, the journal run
id, Omega's run id, the next step and a status (`running`, `finished`, `failed`, `abandoned`). A row
is written as `running` before the run starts, so a kill before the first checkpoint is noticed
too. `finished` is set by the `finished` checkpoint; a `failed` checkpoint only notes the phase,
and the runner decides what the failure means.

**Durable tool journal.** Omega's `SqliteOmegaDurableTaskJournalStore` (from
`@future-agi/omega-core`) lives in `omega-tool-journal.db` beside the database
(`NW_TOOL_JOURNAL_PATH` overrides it; `workflow/journal.ts` opens it lazily). Each incident run
has one stable journal run id, `nw-incident-<id>-run-<n>`, shared by every resume of that run, and
Omega keys each tool step by that id plus the run lineage it stores in the checkpoint. A step that
finished replays from the journal instead of running again.

- `analyse` and `decide` are marked `idempotent`: they change nothing outside Night Watch's own
  records (decide returns the decision already recorded for that incident revision). After a kill
  in the middle of one, Omega finds a `started` record and runs it again.
- `respond` calls the demo shop, so it is **not** marked idempotent. After a kill in the middle of
  it, Omega fails closed: the resume ends `failed` with "its external effect is indeterminate".
  The runner (`afterIndeterminate`) then reconciles: `Responder.reconcile()` asks the shop about
  every action still `starting` (recorded before the call, see data-model.md) and settles or
  re-sends it by its action ID. It records a `workflow_step_indeterminate` event, gives the run a
  fresh journal run id (`...-r<random>`, Omega requires it: the old `started` record can never be
  reused) and resumes from the same checkpoint. `respond` runs again and skips every action that is
  already settled, so no limit is applied twice. A kill during that handling leaves the workflow
  `running`, and the next start does the same again.

**Resume on start-up.** `main.ts` first records `process_started`. If the last lifecycle event is a
`process_started` with no `process_stopped` after it, the previous process was killed: it logs
"detected that night watch was stopped without a clean shutdown" and records one
`process_stopped_detected` event per unfinished incident (`step`, `step_index`, `total_steps`).
The main loop's first tick resumes every `running` workflow before any new work (`resumeWorkflows`
in `loop.ts`), logs "incident N: picked up again from step X of Y (step)" and records
`incident_resumed` (`incident_id`, `step`, `step_index`, `total_steps`). A fresh workflow or a
direct decision job is never started for an incident whose workflow is unfinished. The runner uses
`superstepBudget: "per-invocation"`, so many resumes in one night never hit the superstep limit.

**Two processes.** Each incident run holds a row in `workflow_leases` (owner, host, pid, expiry),
taken in one `BEGIN IMMEDIATE` transaction and renewed every third of its 30 s lifetime and at each
checkpoint. Another process may take it only when it expired, when its owner is on the same host
and its pid is gone (so a restart after `kill -9` does not wait), or when it is held on this host
under this process's own pid by another owner id: that is an earlier, dead process (after a Docker
restart the process is often pid 1 again), so it is taken at once. A process that finds the lease
taken skips the incident (`busy`). Omega's `OmegaRunInProgressError` is treated the same way.

**Fencing.** Every workflow write is fenced by the lease: checkpoints and statuses are written with
`WHERE` the lease row still names this process's owner id (same statement), and run events
(`incident_resumed`, `workflow_step_indeterminate`, `workflow_resume_refused`) are appended only after
the same check in their transaction. A refused write or a failed renewal means another process took
the incident over (say this one was paused past its lease): the run logs "lost its lease", stops
through the drain path at the next checkpoint, writes nothing more and returns `busy`.

**Graph changes.** Omega stamps each checkpoint with a fingerprint of the workflow graph and
refuses to resume it under a different graph (`WorkflowGraphChangedError`). The runner does not
hide that: it logs an error naming the incident, records `workflow_resume_refused`, marks the old
run `abandoned` and starts the incident's workflow again from step 1. That is safe because decide
reuses the recorded decision and respond skips settled action IDs.

**Graceful stop.** SIGTERM and SIGINT abort the shutdown signal, which is Omega's `drain` signal:
running workflows finish their current step and return `waiting` at that checkpoint. They stay
`running` in the table, `process_stopped` is recorded, and the next start says they "will be
picked up again". Model calls get their own signal that aborts only `NW_DRAIN_GRACE_MS` (20 s,
under Docker's 30 s stop grace) after the drain, so a step in flight can finish; a step still
running after the grace fails, but the workflow stays `running` and the step runs again after the
restart. The demo delays (`NW_DEMO_STEP_DELAY_MS`, `NW_DEMO_STEP_PAUSE_MS`) end early on a drain,
are logged as a warning when set and are refused at start-up when `NODE_ENV=production`.

**Indeterminate check.** Only Omega's own refusal counts: the failed step's error must match
Omega's anchored `INDETERMINATE_JOURNAL_STEP` pattern (copied from `omega-core` `dist/runs.js`, which
does not export it) and the failed step must be `respond`. A failed open of the tool journal fails
that step and is tried again on the next one.

**Run log.** Every log line also goes to `runs/<night-id>/night-watch.log` (one synchronous append
per line, so a kill never loses a logged line), with each step's start and each saved checkpoint.

**Night-shift log.** Beside it, `runs/<night-id>/night-shift.log` has one short line per meaningful
moment, `HH:MM  <agent>  <what happened>` in `NW_TIMEZONE` (for example
`03:13  system       picked up again from step 2 of 4 (incident 7)`). It is built only from the
`events` table by one pure formatter (`agents/src/night-shift/format.ts`): addresses masked,
attacker text cut to plain previews, credential-looking values redacted, audit events left out.
The agents bring it up to date every 5 seconds and at shutdown. It is append-only and crash-safe:
`night-shift.state.json` records the last event id written and the log's length; each batch is
appended and fsynced before the state is replaced (temp file and rename), and after a crash between
the two the torn tail is cut back to the recorded length and written again, so a resume never
duplicates a line. A lock file keeps two writers apart, and a state from another database (a fresh
pull-the-plug run) starts the file over. `npm run night-log -- [--night <id>]` rewrites it from the
events; the morning report shows it at the top and the dashboard in its read-only "Night shift" tab
(`GET /api/night-shift/:nightId`).

**Tests.** `agents/src/crash.test.ts` starts the real agents process as a child (TypeScript
sources through `agents/src/testing/ts-hooks.ts`), feeds it a bot flood from three visitors and
kills it with SIGKILL inside a Sentinel poll (before the cursor is saved), in the middle of
analyse, inside respond after the shop applied the limit but before its answer was recorded, and
between decide and respond, restarting it each time. The two precise kills use the test-only
`NW_TEST_CRASH_POINT` (`sentinel_before_cursor_save`, `responder_after_shop_put`; refused in
production), where the process kills itself. It checks every workflow finished, one settling
event per action ID (the cut-off one is an `action_reconciled`), one limit per visitor in the
demo shop, every request line counted exactly once, and the resume lines in the run log.
`workflow/resume.test.ts` covers the two-process guard, same-pid takeover, fencing (a paused run
whose lease was taken over), a drained workflow with a model call in flight, a graph change and
the indeterminate respond step. `npm run demo:pull-the-plug` shows the
same thing for the video.

## Watch out for

- Test this early. Fixing crash safety at the end is much harder.
- Keep the checkpoint folder out of Git, but keep the run log in `runs/`.
