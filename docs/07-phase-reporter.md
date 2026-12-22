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

- **Night id:** the local date the night started on. A night runs from `NW_NIGHT_CUTOFF` (local `HH:MM`, default 12:00) on day D to the same time on day D+1 in `NW_TIMEZONE` (an IANA name, default UTC; `Asia/Kolkata` keeps an Indian evening in one night), so the id is the same before and after a crash. The rule lives in `shared/src/night.ts` and the run logs (`agents/src/lifecycle.ts`) and the dashboard use the same one. `NW_NIGHT_ID` set to a date fixes the night for both the run log and the report; any other value only names the run log folder. Every time in the report and the Discord message is labelled with the zone. "Crash and resume" comes from phase 4's events: each `process_started` after the night's first (or after a `process_stopped_detected`) is a restart, clean or not; `process_stopped_detected` names the step each incident or fix had reached, and `incident_resumed` the step it was picked up again from.
- **Summary (`summary.ts`):** pure functions build a `NightSummary` from SQLite only (incidents, decisions, actions, events, traffic windows, the night's incidents' `fixes`, `decoy_keys` and the night's `trap_requests`), read through the owning phases' own store functions. It holds counts by verdict and action, the timeline, mistakes, cost saved, needs-you items, crash and resume events, and model and Tirion costs.
- **Mistakes (`mistakes.ts`):** when `NW_TRUTH_DIR/traffic-truth.jsonl` exists, its waves that started during the night are compared with each incident that overlaps them in time and shares their visitors or address. That gives false positives (unique real visitors slowed or trapped, and for how long), wrong verdicts, false negatives and attack waves that never raised an incident. False negatives are scored per attack wave: a wave counts as stopped when any incident escalated it, asked for a fix or applied a limit to one of its visitors; limits on real visitors next to it don't count. The agents' own visible mistakes are always listed too: unclear incidents, failed actions, lost limits, failed workflows, fixes the Judge rejected and rule-based fallbacks.
- **Cost saved (`cost.ts`):** requests turned away by a limit (429) and requests trapped visitors sent the trap app instead of the shop (`trap_requests`), multiplied by the measured average time and bytes per request on the path each visitor was hitting. Trapped visitors' own traffic is left out of those averages, since the shop logs it with the trap's tarpit delay. It is always labelled as an estimate.
- **Reporter agent (`reporter-agent.ts`):** an Omega agent that uses `runJson` with a Zod schema. It gets the summary as a delimited JSON data block. The fact check (`fact-check.ts`) only accepts numbers from the summary's numeric fields (never from paths, previews, addresses or other strings), times the summary shows, incident ids as `#id`, and number words or vague quantities (dozens, percent, half, all, most...) only when backed by an exact figure. When the night had mistakes, "What went wrong" must name each one (by `#id`, or by kind when it has no incident) and nothing may say nothing went wrong. The "What went wrong", "Needs you" and "Crash and resume" sections must be there when they have items. The headline is reduced to one plain line, and links other than the summary's GitHub pull request links are removed. If any check fails, the model is unavailable or the per-night cap (`NW_REPORT_MODEL_CALLS`, default 2) is used up, the fixed template writes the report instead. The timeline table always comes from the data.
- **Output:** `runs/<night-id>/morning-report.md` and `summary.json`, overwritten on each run and written atomically.
- **Delivery (`delivery.ts`, `discord.ts`):** the file is always written, and `report_written` is recorded only after it is. Discord (`NW_REPORT_WEBHOOK_URL`, only `https://discord.com` or `discordapp.com` and an `/api/webhooks/` path) gets a message under 2000 characters with a 10-second timeout, 2 retries that honour `Retry-After`, and no redirects; it never shows the webhook token. Email (`email-config.ts`, `graph-auth.ts`, `graph-device.ts`, `graph-mail.ts`, `email-message.ts`, `mail-html.ts`) goes through Microsoft Graph with the global `fetch`: app-only (client credentials, `NW_GRAPH_TENANT_ID`, `NW_GRAPH_CLIENT_ID`, `NW_GRAPH_CLIENT_SECRET`, sent from `NW_REPORT_EMAIL_FROM` with `/users/{from}/sendMail`) or, with `NW_GRAPH_MODE=delegated`, a refresh token saved once by `npm run graph-login` (device code flow, scopes `offline_access Mail.Send`, tenant `consumers` by default, token file 0600 outside the repository, rotated tokens saved back atomically) and `/me/sendMail`. The email is HTML made from the report's own sections and the first 12 timeline rows by a small converter that escapes everything first, runs in linear time and links only the summary's pull request URLs; addresses stay masked and the footer names the server and time. Both calls have a 15-second timeout and one retry on 429 or 5xx that honours `Retry-After`; a 401 or 403 names the permission, consent, policy or mailbox to check; errors carry only status and error codes. The access token is cached until 5 minutes before it expires. Settings are checked with Zod at start-up (GUID ids, or `consumers`, `organizations`, `common` for a delegated tenant; valid addresses, at most 20 recipients). With `NW_REPORT_EMAIL_TO` but no Graph settings, email is "skipped, not configured", never a failure. Each send is recorded in `report_deliveries` (migration 8, one row per night and channel) as "starting" and then "sent" or "failed". A night already sent is not sent again. A "starting" row (a crash or a stop in the middle of a send) is reported as "delivery uncertain" and sent again after 15 minutes, marked as a possible duplicate. The watcher retries failed or missing deliveries every 5 minutes, up to 5 attempts. On shutdown a send stops at once: mid-request it stays uncertain, between tries it is recorded as failed.
- **Events:** `report_written` (`night_id`, `path`, the writer, and the saved-work estimate) and `report_delivered` (`night_id`, `channel`, `ok`, `detail`; `ok: false` for a failed send), as the dashboard reads them; `report_delivery_starting` is recorded before each send. There is no dollar figure, so `cost_saved_usd` is not sent. The night's model call count leaves out the Reporter's own calls (they happen after the summary is built), and the report says so.
- **Trigger:** run `npm run report -- --night YYYY-MM-DD` (add `--no-model` or `--no-deliver` if needed). It delivers to every configured channel; one that already has the night is skipped unless `--resend` is given. The agents also write the report themselves once per night, when `NW_NIGHT_END` (local HH:MM, which must differ from the cutoff) passes, when the truth file shows the night's last wave ended and `NW_REPORT_QUIET_MS` has passed (a wave with no `ended` line counts as ended `NW_REPORT_MAX_WAVE_MS` after it started, default 1 hour), or at the cutoff at the latest. They also catch up on the last 3 nights that had activity but no report. In Docker the truth folder (`NW_TRUTH_HOST_DIR`, default `./runs/truth`) is mounted read-only into the agents. With neither `NW_NIGHT_END` nor a truth file, the agents log a warning at start-up that the report waits for the cutoff.
- **Privacy:** the last octet of every IPv4 address is masked, and the tail of IPv6 addresses too. Attacker-chosen text (paths, ids) only appears as short previews limited to letters, digits and `/._-?`. Secrets are never read into the summary.

## Sample

This report was generated by the template from the test fixture night (`agents/src/testing/report-fixture.ts`) with its truth file. The fixture night has a bot flood, a student rush that was wrongly slowed for 40 s, a trapped scanner, password guessing sent to Tirion, an unclear incident, a limit that failed, a restart and a missed wave.

```markdown
# Good morning. Here's last night.

_Night 2026-12-17 (2026-12-17 12:00 to 2026-12-18 12:00 UTC)._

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

- 02:30 UTC: Night Watch stopped without a clean shutdown around 02:21 UTC; started again at 02:30 UTC.
- 02:30 UTC: Incident #2 was at step 3 of 4 (respond).
- 02:30 UTC: Picked up incident #2 again from step 3 of 4 (respond).
- 02:31 UTC: The demo shop restarted; I put 0 limit(s) back.

## Cost of the night

2 model calls, 1 rule-based answer, 0 Tirion runs, no cost recorded. The Reporter's own model calls for this report are not counted.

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
