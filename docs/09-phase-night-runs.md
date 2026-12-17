# Phase 9: Night runs

## Goal

Prove the agents work on their own: one practice night to find problems, then the official run of **at least 6 unattended hours**.

## The rule

- Start the agents and don't touch them for at least 6 hours in a row.
- The log must show timestamps.
- If an agent stops to ask something, that's allowed, but answering it counts as touching it.
- Faked logs mean disqualification.

## Before each run: checklist

- [ ] All earlier phases pass their "done when" lists
- [ ] The quality gate passes on `main`
- [ ] Traffic schedule set: random waves of every pattern through the night
- [ ] Model spending limit set at the provider
- [ ] Tirion run cap and timeout set
- [ ] Laptop plugged in, sleep turned off, Wi-Fi stable
- [ ] Docker running and enough disk space
- [ ] Nothing in the pipeline waits for a human answer (`fail-on-ask` on)
- [ ] A screen recording is ready for the crash test, if doing it that night

## Practice night

- Run the full night as if it were official.
- In the morning, list everything that broke, and fix it before the official run.
- Tune Sentinel thresholds using the real logs.

## Official run

1. Start the agents and the traffic schedule.
2. Leave everything alone for 6+ hours.
3. In the morning, check the log covers 6 untouched hours, then commit the run log to `runs/`.
4. Keep the morning report for the video.

The pull-the-plug test for the video can be recorded on a separate, shorter run, so the official 6 hours stay untouched.

## Optional: QuillPrint, carefully

If everything works and there's time:

- Connect Night Watch to QuillPrint's logs **read-only**.
- Only small waves against live QuillPrint, well below what it has handled before, with a hard limit and a stop switch.
- No actions on live QuillPrint without a staging copy and phase 10's checks.
- Take a database backup first, and check that it restores.
- Keep all QuillPrint details out of the public log.

## Done when

- [ ] Practice night completed and its problems fixed
- [ ] Official run log shows 6+ untouched hours, committed to `runs/`
- [ ] The morning report from that night is saved

## Watch out for

- Do the official run with a spare night left after it, in case it fails.
- A Mac goes to sleep easily. Use `caffeinate` or turn sleep off in settings.
