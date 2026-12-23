# Official unattended run: 22 Dec 2026

**[See the designed morning report](morning-report.png)** (a picture of `morning-report.html`, made after the run from its saved data)

Night Watch ran on a live server on the open internet (AWS Lightsail `web-prod-01`, Mumbai) guarding
https://shop.gowshik.in, a test copy of QuillPrint with fake products, plus a decoy SSH server on
port 22. Nobody touched the agents, the server or the traffic during the window below.

## Timeline (Asia/Kolkata)

| When | What |
|---|---|
| 03:07:46 | Attempt 1 started |
| 04:44:18 | Attempt 1 stopped: the Judge ran the whole test suite on the 2-vCPU server and 21 server-starting tests timed out, so every Tirion fix was rejected. Fixed in `cf427fa` (the Judge tests the fix scope with server-sized timeouts; CI still runs the full suite before the SonarQube gate). Its logs are in `attempt-1/`. |
| 04:49:49 | Attempt 2 started at `cf427fa` (the official run) |
| 10:49:49 | 6 untouched hours complete |
| 11:35 | The Reporter wrote the morning report on its own |
| 11:36:23 | Agents stopped after the report |

Exact entries: [run-starts-and-stops.txt](run-starts-and-stops.txt).

## What was real and what was a drill

- **Drills:** our traffic script (`node traffic/dist/main.js --schedule --duration 23400 --intensity 3`)
  ran on the server against the shop for 6.5 hours: random waves of bot floods, student rushes,
  scanners and password guessing. 59 of the 63 incidents came from it.
- **Real internet traffic:** 16 distinct real visitors made 349 requests to the public site. Two of
  them were scanners probing for secrets; the agents opened 5 incidents for them and trapped,
  slowed or (when unsure) only watched them. Real visitor addresses are hashed (`pv-...`) and never
  stored.
- **Decoy SSH:** real internet clients connected and read the SSH banner, but none tried a
  password during the window, so there was no SSH block this night.

## Results (from [morning-report.md](morning-report.md) and [summary.json](summary.json))

- 63 incidents: 59 attacks, 4 real rushes (all let through), 0 unclear.
- 29 slow-downs and 20 trap hand-offs, 56 limits applied, 0 failed, all expiring on their own.
- 396 model calls (Sonnet through Claude Code on a Claude plan, no API key); 14 answers used the
  rule-based fallback after the per-incident model cap.
- 8 fix requests, 4 Tirion runs (Opus), 3 pull requests (#1, #2, #3). Each passed all 8 Judge
  checks (scope, dependencies, lint, typecheck, tests, build, attack replay, student-rush replay)
  and was then blocked by CI before the SonarQube gate: a test outside the fix's scope assumed the
  weak spot was still open, and one file was not Prettier-formatted. Nothing merged. The nightly cap
  then skipped 7 more fix requests. The fixes for this are in `6b0dfef`, `cbc282a`, `f087501`,
  `591f815` and `9a0d10f`, pushed after the window.
- No crashes or restarts during attempt 2.

## Files

- `night-shift.log`: one line per meaningful moment.
- `night-watch.log`: the agents' detailed run log.
- `morning-report.md`, `summary.json`: the Reporter's output.
- `morning-report.html` is a printable page made after the run by `npm run report-page` from
  `summary.json` and `report-notes.json`, the notes a person added.
- `attempt-1/`: logs of the stopped first attempt.
