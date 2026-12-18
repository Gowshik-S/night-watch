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

## How it is built

Code lives in `agents/src/report/`.

- **Night id:** the UTC date the night started on. Everything from 12:00 UTC on day D to 12:00 UTC on day D+1 is night D, so the id is the same before and after a crash. "Crash and resume" comes from phase 4's events: each `process_started` after the night's first (or after a `process_stopped_detected`) is a restart, clean or not; `process_stopped_detected` names the step each incident or fix had reached, and `incident_resumed` the step it was picked up again from.
- **Summary (`summary.ts`):** pure functions build a `NightSummary` from SQLite only (incidents, decisions, actions, events, traffic windows, the night's incidents' `fixes`, `decoy_keys` and the night's `trap_requests`), read through the owning phases' own store functions. It holds counts by verdict and action, the timeline, mistakes, cost saved, needs-you items, crash and resume events, and model and Tirion costs.
- **Mistakes (`mistakes.ts`):** when `NW_TRUTH_DIR/traffic-truth.jsonl` exists, each incident is compared with the waves that overlap it in time and share its visitors or address. That gives false positives (real visitors slowed or trapped, how many, how long), wrong verdicts, false negatives (attacks let through, including limits that never took effect) and attack waves that never raised an incident. The agents' own visible mistakes are always listed too: unclear incidents, failed actions, lost limits, failed workflows, fixes the Judge rejected and rule-based fallbacks.
- **Cost saved (`cost.ts`):** requests turned away by a limit (429) and requests trapped visitors sent the trap app instead of the shop (`trap_requests`), multiplied by the measured average time and bytes per request on the path each visitor was hitting. Trapped visitors' own traffic is left out of those averages, since the shop logs it with the trap's tarpit delay. It is always labelled as an estimate.
- **Reporter agent (`reporter-agent.ts`):** an Omega agent that uses `runJson` with a Zod schema. It gets the summary as a delimited JSON data block. Every number it writes must appear in the summary, and the "What went wrong", "Needs you" and "Crash and resume" sections must be there when they have items. If any check fails, the model is unavailable or the per-night cap (`NW_REPORT_MODEL_CALLS`, default 2) is used up, the fixed template writes the report instead. The timeline table always comes from the data.
- **Output:** `runs/<night-id>/morning-report.md` and `summary.json`, overwritten on each run and written atomically.
- **Delivery (`delivery.ts`):** the file is always written. Discord (`NW_REPORT_WEBHOOK_URL`) gets a message under 2000 characters with a 10-second timeout and 2 retries; it never shows the webhook token. Email is a stub. Each send is recorded in `report_deliveries` (migration 8, one row per night and channel) as "starting" and then "sent" or "failed". A night already sent, or one left "starting" by a crash, is not sent again.
- **Events:** `report_written` (`night_id`, `path`, the writer, and the saved-work estimate) and `report_delivered` (`night_id`, `channel`, `ok`, `detail`; `ok: false` for a failed send), as the dashboard reads them; `report_delivery_starting` is recorded before each send. There is no dollar figure, so `cost_saved_usd` is not sent.
- **Trigger:** run `npm run report -- --night YYYY-MM-DD` (add `--no-model` or `--no-deliver` if needed). The agents also write the report themselves once per night, when `NW_NIGHT_END` (HH:MM UTC) passes, or when the truth file shows the last wave ended and `NW_REPORT_QUIET_MS` has passed.
- **Privacy:** the last octet of every IPv4 address is masked, and the tail of IPv6 addresses too. Attacker-chosen text (paths, ids) only appears as short previews limited to letters, digits and `/._-?`. Secrets are never read into the summary.

## Sample

This report was generated by the template from the test fixture night (`agents/src/testing/report-fixture.ts`) with its truth file. The fixture night has a bot flood, a student rush that was wrongly slowed for 40 s, a trapped scanner, password guessing sent to Tirion, an unclear incident, a limit that failed, a restart and a missed wave.

```markdown
# Good morning. Here's last night.

_Night 2026-12-17 (2026-12-17T12:00:00.000Z to 2026-12-18T12:00:00.000Z)._

**A busy night: 3 attacks stopped, 1 real rush let through, 1 thing needs you.**

## What happened

- 6 incidents: 4 attack, 1 real rush, 1 unclear, 0 undecided.
- Actions: 2 slow down, 1 trap, 2 watch, 1 fix request, 0 handed to you.
- 5 limits applied, 1 failed.
- The trap held 1 visitor.

## What went wrong

Checked against what the traffic script really sent.
- I slowed down 3 real visitor(s) (student-rush) for up to 40 s in incident #2.
- I let an attack through in incident #5 (bot-flood): verdict unclear, action watch.
- I let an attack through in incident #6 (bot-flood): I chose slow_down, but the limit never took effect.
- A bot-flood wave (w-ghost) never raised an incident, so it went through unnoticed.
- I couldn't tell whether incident #5 was an attack or a rush.
- A slow_down limit for incident #6 failed: internal limits API is not configured.
- 1 agent answer(s) came from the rule-based fallback instead of the model: per-hour model call cap of 200 reached.
- 1 line(s) of the traffic truth file couldn't be read, so scoring may be incomplete.

## Server cost saved

Estimate: 400 requests turned away, about 2 s of server time and 0.4 MB saved (worked out as blocked and trapped requests × the measured average time and bytes per request on the path each visitor was hitting).

## Needs you

- Have a look at incident #5: I couldn't tell attack from rush.

## Crash and resume

- 02:30: Night Watch stopped without a clean shutdown around 02:21; started again at 02:30.
- 02:30: Incident #2 was at step 3 of 4 (respond).
- 02:30: Picked up incident #2 again from step 3 of 4 (respond).
- 02:31: The demo shop restarted; I put 0 limit(s) back.

## Cost of the night

2 model calls, 1 rule-based answer, 0 Tirion runs, no cost recorded.

## Timeline

| Time (UTC) | Incident | Who | Verdict | Action | Result |
|---|---|---|---|---|---|
| 02:00 | #1 | bot-1 | attack (flood) | slow_down | 1 visitor(s) slowed down for up to 600 s |
| 02:20 | #2 | 203.0.113.x | real_rush | watch | 3 visitor(s) slowed down for up to 40 s |
| 02:40 | #3 | scan-9 | attack (scan) | trap | 1 visitor(s) trapped for up to 900 s |
| 03:00 | #4 | pw-1 | attack (password_guessing) | request_fix | fix requested from Tirion |
| 03:20 | #5 | odd-1 | unclear | watch | watched, nobody limited |
| 03:30 | #6 | bot-2 | attack (flood) | slow_down | limit failed: internal limits API is not configured |

---
Written from the fixed template (no model configured). Server cost saved is an estimate. Addresses are masked.
```
