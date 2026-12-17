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

## Watch out for

- Test this early. Fixing crash safety at the end is much harder.
- Keep the checkpoint folder out of Git, but keep the run log in `runs/`.
