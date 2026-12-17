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
