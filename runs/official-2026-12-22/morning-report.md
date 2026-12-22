# Good morning. Here's last night.

_Night 2026-12-21 (2026-12-21 12:00 to 2026-12-22 12:00 Asia/Kolkata)._

## Night-shift log (Asia/Kolkata)

```text
04:51  system       process started
04:55  sentinel     flood from 1 visitor, 27 req/s
04:55  analyst      attack: flood (80% sure)
04:55  commander    slow down 1 visitor for 10 min
04:55  responder    slowed v-8b62 for 10 min
04:56  analyst      attack: flood (96% sure)
04:56  commander    slow down 1 visitor for 10 min
04:56  responder    slowed v-8b62 for 10 min
04:58  sentinel     scan from 1 visitor, 8 decoy hits
04:58  analyst      attack: scan (93% sure)
04:58  commander    send 1 visitor to the trap for 30 min
04:58  responder    sent v-7f65 to the trap for 30 min
04:58  analyst      attack: scan (93% sure)
04:58  commander    send 1 visitor to the trap for 15 min
05:04  sentinel     flood from 1 visitor, 14 req/s
05:04  analyst      attack: flood (80% sure)
05:04  commander    slow down 1 visitor for 10 min
05:04  responder    slowed v-4ebf for 10 min
05:04  analyst      attack: flood (95% sure)
05:04  commander    slow down 1 visitor for 10 min
05:04  responder    slowed v-4ebf for 10 min
05:06  responder    limit on v-8b62 expired
05:14  sentinel     scan from 1 visitor, 3 decoy hits
05:14  responder    limit on v-4ebf expired
05:14  analyst      attack: scan (85% sure)
05:14  commander    send 1 visitor to the trap for 15 min
05:14  responder    sent v-ee4c to the trap for 15 min
05:14  analyst      attack: scan (93% sure)
05:14  commander    send 1 visitor to the trap for 30 min
05:14  responder    sent v-ee4c to the trap for 30 min
05:17  sentinel     password guessing from 1 visitor, 16 failed logins
05:18  analyst      attack: password guessing (85% sure, the measured numbers set it)
05:18  commander    slow down 1 visitor for 15 min
05:18  responder    slowed v-ee7d for 15 min
05:21  sentinel     password guessing from 1 visitor, 16 failed logins
05:21  analyst      attack: password guessing (85% sure, the measured numbers set it)
05:21  commander    slow down 1 visitor for 15 min
05:21  responder    slowed v-89ac for 15 min
05:21  analyst      attack: password guessing (93% sure)
05:21  commander    slow down 1 visitor for 15 min
…  400 more lines in night-shift.log
10:58  commander    ask tirion to fix the weak spot
10:58  commander    asked tirion to fix password_guessing
10:58  fixer        tirion started on password_guessing
10:58  fixer        fix skipped: the nightly cap of 4 Tirion runs is reached
10:59  responder    limit on v-9eda expired
11:02  sentinel     password guessing from 1 visitor, 12 failed logins
11:02  analyst      attack: password guessing (85% sure, the measured numbers set it)
11:02  commander    slow down 1 visitor for 15 min
11:02  responder    slowed v-4e93 for 15 min
11:02  analyst      attack: password guessing (93% sure)
11:02  commander    ask tirion to fix the weak spot
11:02  commander    asked tirion to fix password_guessing
11:02  fixer        tirion started on password_guessing
11:02  fixer        fix skipped: the nightly cap of 4 Tirion runs is reached
11:02  responder    limit on v-53f3 expired
11:05  sentinel     flood from 1 visitor, 5.1 req/s
11:06  analyst      attack: flood (80% sure)
11:06  commander    slow down 1 visitor for 10 min
11:06  responder    slowed v-e4d1 for 10 min
11:06  analyst      attack: flood (96% sure)
11:06  commander    slow down 1 visitor for 10 min
11:06  responder    slowed v-e4d1 for 10 min
11:12  sentinel     flood from 1 visitor, 13 req/s
11:12  analyst      attack: flood (70% sure)
11:12  commander    slow down 1 visitor for 10 min
11:12  responder    slowed v-165f for 10 min
11:12  analyst      attack: flood (95% sure)
11:12  commander    slow down 1 visitor for 10 min
11:12  responder    slowed v-165f for 10 min
11:13  responder    limit on v-e27c expired
11:16  responder    limit on v-e4d1 expired
11:17  responder    limit on v-4e93 expired
11:17  sentinel     scan from 1 visitor, 10 decoy hits
11:17  analyst      attack: scan (80% sure)
11:17  commander    send 1 visitor to the trap for 15 min
11:17  responder    sent v-4ae4 to the trap for 15 min
11:18  analyst      attack: scan (90% sure)
11:18  commander    send 1 visitor to the trap for 30 min
11:18  responder    sent v-4ae4 to the trap for 30 min
11:22  responder    limit on v-165f expired
```

**A busy night: 56 attacks stopped, 4 real rushes let through, 11 things need you.**

## What happened

- 63 incidents: 59 attack, 4 real rush, 0 unclear, 0 undecided.
- Actions: 29 slow down, 20 trap, 0 SSH block, 6 watch, 8 fix request, 0 handed to you.
- 56 limits applied, 0 failed.
- The trap held 20 visitors and logged 227 tries (such as /src/.env, /core/.env, /core/app/.env).
- Tirion fix for incident #7: failed.
- Tirion fix for incident #11: failed.
- Tirion fix for incident #16: failed.
- Tirion fix for incident #17: failed.
- Tirion fix for incident #40: skipped.
- Tirion fix for incident #41: skipped.
- Tirion fix for incident #46: skipped.
- Tirion fix for incident #51: skipped.
- Tirion fix for incident #57: skipped.
- Tirion fix for incident #59: skipped.
- Tirion fix for incident #60: skipped.

## What went wrong

No traffic truth file, so these are the mistakes I can see myself.
- Tirion's fix for incident #7 didn't make it (failed): the SonarQube quality gate failed: SonarQube quality gate: FAILURE (link removed).
- Tirion's fix for incident #11 didn't make it (failed): the SonarQube quality gate failed: SonarQube quality gate: FAILURE (link removed).
- Tirion's fix for incident #16 didn't make it (failed): the SonarQube quality gate failed: SonarQube quality gate: FAILURE (link removed).
- Tirion's fix for incident #17 didn't make it (failed): Tirion's run failed (incomplete: recovery_exhausted: incomplete).
- Tirion's fix for incident #40 didn't make it (skipped): the nightly cap of 4 Tirion runs is reached.
- Tirion's fix for incident #41 didn't make it (skipped): the nightly cap of 4 Tirion runs is reached.
- Tirion's fix for incident #46 didn't make it (skipped): the nightly cap of 4 Tirion runs is reached.
- Tirion's fix for incident #51 didn't make it (skipped): the nightly cap of 4 Tirion runs is reached.
- Tirion's fix for incident #57 didn't make it (skipped): the nightly cap of 4 Tirion runs is reached.
- Tirion's fix for incident #59 didn't make it (skipped): the nightly cap of 4 Tirion runs is reached.
- Tirion's fix for incident #60 didn't make it (skipped): the nightly cap of 4 Tirion runs is reached.
- 14 agent answer(s) came from the rule-based fallback instead of the model: per-incident model call cap of 8 reached.
- 17 model verdict(s) were less sure than the measured numbers of a clear-cut attack, so the rule-based confidence was used as the floor.

## Server cost saved

Estimate: 34422 requests turned away and 227 sent to the trap, about 238.9 s of server time and 17.52 MB saved (worked out as blocked and trapped requests × the measured average time and bytes per request on the path each visitor was hitting).

## Needs you

- Tirion couldn't finish the fix for incident #7; the weak spot is still open.
- Tirion couldn't finish the fix for incident #11; the weak spot is still open.
- Tirion couldn't finish the fix for incident #16; the weak spot is still open.
- Tirion couldn't finish the fix for incident #17; the weak spot is still open.
- Tirion couldn't finish the fix for incident #40; the weak spot is still open.
- Tirion couldn't finish the fix for incident #41; the weak spot is still open.
- Tirion couldn't finish the fix for incident #46; the weak spot is still open.
- Tirion couldn't finish the fix for incident #51; the weak spot is still open.
- Tirion couldn't finish the fix for incident #57; the weak spot is still open.
- Tirion couldn't finish the fix for incident #59; the weak spot is still open.
- Tirion couldn't finish the fix for incident #60; the weak spot is still open.

## Crash and resume

No crashes or restarts.

## Cost of the night

396 model calls, 14 rule-based answers, 4 Tirion runs, no cost recorded. The Reporter's own model calls for this report are not counted.

## Timeline

| Time (Asia/Kolkata) | Incident | Who | Verdict | Action | Result |
|---|---|---|---|---|---|
| 04:55 | #1 | v-8b626174 | attack (flood) | slow_down | 1 visitor(s) slowed down for up to 600 s |
| 04:58 | #2 | v-7f65d310 | attack (scan) | trap | 1 visitor(s) trapped for up to 1802 s |
| 05:04 | #3 | v-4ebff24a | attack (flood) | slow_down | 1 visitor(s) slowed down for up to 601 s |
| 05:14 | #4 | v-ee4c1cd1 | attack (scan) | trap | 1 visitor(s) trapped for up to 1802 s |
| 05:17 | #5 | v-ee7d201e | attack (password_guessing) | slow_down | 1 visitor(s) slowed down for up to 901 s |
| 05:21 | #6 | v-89acf38f | attack (password_guessing) | slow_down | 1 visitor(s) slowed down for up to 900 s |
| 05:29 | #7 | v-324eece1 | attack (password_guessing) | request_fix | 1 visitor(s) slowed down for up to 301 s |
| 05:43 | #8 | v-bcd625d2 | attack (scan) | trap | 1 visitor(s) trapped for up to 901 s |
| 05:44 | #9 | v-9ee8dea1 | attack (flood) | slow_down | 1 visitor(s) slowed down for up to 601 s |
| 05:49 | #10 | v-fc62aff8 | attack (flood) | slow_down | 1 visitor(s) slowed down for up to 602 s |
| 05:55 | #11 | v-8a00044e | attack (password_guessing) | request_fix | 1 visitor(s) slowed down for up to 301 s |
| 06:00 | #12 | v-3ccbe8e8 | attack (password_guessing) | slow_down | 1 visitor(s) slowed down for up to 900 s |
| 06:04 | #13 | v-cec47da8 | attack (flood) | slow_down | 1 visitor(s) slowed down for up to 300 s |
| 06:10 | #14 | v-5a04515e | attack (scan) | trap | 1 visitor(s) trapped for up to 1801 s |
| 06:16 | #15 | v-9779a19d | attack (scan) | trap | 1 visitor(s) trapped for up to 1802 s |
| 06:22 | #16 | v-dade9153 | attack (password_guessing) | request_fix | 1 visitor(s) slowed down for up to 301 s |
| 06:25 | #17 | v-75a4805a | attack (password_guessing) | request_fix | 1 visitor(s) slowed down for up to 302 s |
| 06:29 | #18 | v-fc50eed6 | attack (password_guessing) | slow_down | 1 visitor(s) slowed down for up to 902 s |
| 06:30 | #19 | v-e07445d9 | attack (scan) | trap | 1 visitor(s) trapped for up to 900 s |
| 06:35 | #20 | v-c2e2a526 | attack (flood) | slow_down | 1 visitor(s) slowed down for up to 601 s |
| 06:41 | #21 | 203.0.113.x | real_rush | watch | watched, nobody limited |
| 06:44 | #22 | v-e7525f87 | attack (scan) | trap | 1 visitor(s) trapped for up to 900 s |
| 06:52 | #23 | v-aa1c8033 | attack (scan) | trap | 1 visitor(s) trapped for up to 901 s |
| 06:56 | #24 | v-86ba8393 | attack (scan) | trap | 1 visitor(s) trapped for up to 902 s |
| 07:12 | #25 | v-f875cc9e | attack (password_guessing) | slow_down | 1 visitor(s) slowed down for up to 901 s |
| 07:17 | #26 | v-473b04cd | attack (scan) | trap | 1 visitor(s) trapped for up to 902 s |
| 07:26 | #27 | v-701807b0 | attack (password_guessing) | slow_down | 1 visitor(s) slowed down for up to 901 s |
| 07:29 | #28 | 203.0.113.x | real_rush | watch | watched, nobody limited |
| 07:35 | #29 | 192.0.2.x | real_rush | watch | watched, nobody limited |
| 07:42 | #30 | v-2e8a5e28 | attack (scan) | trap | 1 visitor(s) trapped for up to 902 s |

…and 33 more in summary.json.

---
Written from the fixed template (the agent's text failed the fact check: the number word "One" is not backed by the summary; the number 1 is not in the summary; the number 2 is not in the summary). Server cost saved is an estimate. Addresses are masked.
