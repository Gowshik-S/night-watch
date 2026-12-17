# Phase 7: The morning report

## Goal

When I wake up, a short, honest report tells me what happened, what was fixed and what needs me.

## Why it matters

- The demo needs it, and the judges look for a readable log.
- It's the entry for the **Best Morning Report** bonus (AirPods). WeMakeDevs looks for a report that is clear, useful, honest about what went wrong and fun to read.

## What the report contains

1. **One-line summary:** "A busy night: 2 attacks stopped, 1 student rush let through, 1 fix waiting for you."
2. **Timeline:** each incident with time, verdict, action and result.
3. **What went wrong:** real mistakes, such as real visitors slowed down, a fix Tirion couldn't finish, or a crash and resume.
4. **Server cost saved:** estimated compute the blocked traffic would have used.
5. **Needs you:** pull requests to approve, unclear incidents, key changes waiting for approval.
6. **Crash and resume:** "Stopped at 03:12, picked up again from step 4 of 6."

## Example

> **Good morning. Here's last night.**
> 2 bot floods slowed down, 1 scanner trapped, 1 student rush let through.
> Someone took the decoy key and tried it, so I disabled it and made a new one.
> The password guessing hit the login page, so Tirion wrote a fix. SonarQube passed it, and it's waiting for you.
> **What went wrong:** I slowed down 12 real visitors for 40 seconds before I saw it was a rush.
> **Needs you:** 1 pull request to approve.

## Where it goes

Decided in [decisions.md](decisions.md): a Discord message, an email, a one-page dashboard, or printed on paper. A file in `runs/` is always written as well.

## Steps

1. Ask Tirion to build the Reporter as an Omega agent that reads the night's records, not raw logs.
2. Add the chosen delivery method.
3. Check the report on the practice night and make it shorter and clearer.

## Done when

- [ ] A report is written to `runs/` every morning
- [ ] It lists mistakes, not only wins
- [ ] It's delivered through the chosen channel
- [ ] It contains no secrets, real IP addresses or customer data
- [ ] The quality gate passes

## Starter prompt for Tirion

> Build the Night Watch Reporter as an Omega agent. It reads the night's incident records (not raw logs) and writes runs/<date>/morning-report.md with: a one-line summary, a timeline of incidents with verdict, action and result, a "what went wrong" section, estimated server cost saved, a "needs you" list with links to pull requests, and any crash-and-resume events. Keep it short, honest and friendly. Never include secrets, real IP addresses or customer data. Then deliver it through <chosen channel>. Keep the SonarQube checks passing.

## Watch out for

- Honest beats impressive. The event's own tip says a report that admits what went wrong beats one that only shows wins.
- Keep it short enough to read in under a minute.
