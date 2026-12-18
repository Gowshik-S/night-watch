# Phase 8: Live dashboard

## Goal

A live, read-only screen that shows the agents working: which agent has the incident, what it decided, what action is running and when it expires. It makes the demo video easy to follow and doubles as the morning report page.

## Why it matters

- **Demo video (10 points):** judges see the pipeline move instead of reading logs.
- **Proof of the hard parts:** the pull-the-plug test is visible, because the graph freezes and then continues from the right step.
- **Best Morning Report bonus:** the event page suggests "a one-page dashboard of the night's work".

## Design decisions

| Decision | Choice | Why |
|---|---|---|
| Look | **2D** live pipeline with smooth animation | Fastest to understand, light on the laptop, smooth to record |
| 3D | Not in the core. Optional polish only if every other phase is finished | Doesn't earn points, costs time, adds SonarQube risk |
| Control | **Read-only.** No approve, block or restart buttons | Clicking anything during the 6-hour run counts as touching the agents |
| Access | Local only (`127.0.0.1`) | Never expose the agents' internals online |
| Code | Built fresh for this project | Copying the college IAM project's dashboard would count as a recycled project |

## What the screen shows

| Area | Shows |
|---|---|
| **Pipeline graph** | Sentinel, Analyst, Commander, Responder, Fixer (Tirion), Judge, Reporter as boxes with arrows. The active box glows; finished ones turn green; failed ones turn red |
| **Live traffic** | Requests per second, with each wave marked as rush, flood, scanner or password guessing |
| **Current incident** | Verdict, confidence, evidence in plain words, chosen action |
| **Active limits** | Each limit or trap with a countdown until it expires |
| **Tirion and SonarQube** | Fix in progress, Judge checks ticking off, quality gate result, pull request link |
| **Crash and resume** | A clear marker: "stopped at step 4", then "picked up again from step 4" |
| **Night summary** | Counts for the night, cost saved, and "needs you" items. This is the morning report view |

## How it gets live data

1. Agents already write every change to the append-only `events` table (see [data-model.md](data-model.md)).
2. A small read-only endpoint streams new events to the browser with **Server-Sent Events**.
3. The browser updates the graph as events arrive. On reload, it replays the events in order, so the screen always matches the database.

The dashboard never writes to the database and never talks to the agents directly.

## Stack

| Part | Choice |
|---|---|
| Frontend | Vite, React and TypeScript |
| Pipeline graph | React Flow |
| Charts | A small charting library such as Recharts |
| Live updates | Server-Sent Events from a read-only Fastify endpoint |

## Recording the video

- Dashboard full screen, with my face cam in a small corner.
- Speed up quiet stretches; keep real speed for decisions, the Tirion fix and the crash test.
- The video must still show Tirion building with SonarQube checks, so cut to Tirion for that part.

## Steps

1. Ask Tirion to add the read-only Server-Sent Events endpoint.
2. Ask Tirion to build the dashboard: pipeline graph first, then incident panel, limits, Tirion and SonarQube panel, crash marker and night summary.
3. Run a full incident and the crash test while watching the screen.
4. Make sure SonarQube still passes, including test coverage for the dashboard's data logic.

## Done when

- [ ] The graph updates live as an incident moves through the agents
- [ ] Limits count down and disappear when they expire
- [ ] The crash and resume are clearly visible
- [ ] Reloading the page shows the same state as before
- [ ] There are no buttons that change anything
- [ ] It only listens on `127.0.0.1`
- [ ] The quality gate passes

## Starter prompt for Tirion

> Build dashboard/ for Night Watch with Vite, React and TypeScript. It is read-only and local only. Add a read-only Fastify endpoint that streams new rows from the append-only events table using Server-Sent Events, and replays past events on connect. The dashboard shows: a React Flow pipeline graph of Sentinel, Analyst, Commander, Responder, Fixer, Judge and Reporter, where the active agent glows, finished steps turn green and failures turn red; live requests per second with traffic waves labelled; the current incident's verdict, confidence, evidence and action; active limits and traps with countdowns; the Tirion fix, Judge checks, SonarQube result and pull request link; a clear crash and resume marker; and a night summary view. No buttons that change anything. Keep the data logic in small tested functions. Keep the SonarQube checks passing.

## Watch out for

- Build it only after phases 3, 4 and 6 work. A beautiful screen on top of broken agents won't score.
- Keep the visual logic separate from the data logic, and test the data logic, so SonarQube's coverage check passes.
- Never show real IP addresses, keys or customer data on screen, because the video is public.

## As built

Everything lives in the `dashboard` workspace.

| Part | Where | Notes |
|---|---|---|
| Read-only events API | `dashboard/src/server/` | Fastify on `127.0.0.1` (only `0.0.0.0` inside its container). Opens SQLite with `readOnly: true` and `PRAGMA query_only`. Only GET routes |
| Event kind to screen state | `dashboard/src/state/event-map.ts` | One table: each kind the agents emit, the agents file that appends it, and its real payload. Audit-trail kinds (`fix_queued`, `fix_step_*`, `report_delivery_starting`, `shop_boot_seen`, `windows_pruned`, `trap_requests_pruned`) and unknown kinds go to the "Other activity" feed. A test checks the table against `agents/src/db/events.ts` |
| Wire parsing | `dashboard/src/state/wire.ts`, `morning.ts` | Zod schemas for what the screen receives (events, traffic rows, summaries) and for the Reporter's `summary.json` |
| Pure reducer | `dashboard/src/state/reducer.ts` | `reduce(state, event)`; ignores IDs it has already applied, so replays and reconnects give the same state |
| Screen | `dashboard/src/web/` | Vite + React. Live view and morning report (`#/summary`). No buttons, inputs or forms |

API routes:

| Route | What it returns |
|---|---|
| `GET /api/events?after=<id>&limit=<n>` | Events in ID order, a page at a time (`last_id`, `has_more`) |
| `GET /api/stream?after=<id>` | Server-Sent Events: replays from `Last-Event-ID` (or `after`), then streams new rows by polling the table by ID; heartbeats; waits for the socket to drain |
| `GET /api/traffic?after=<id>` | Sentinel's per-address `traffic_windows` rows, for requests per second: served (`requests`) and turned away by a limit with 429 (`limited`), stacked on the chart so a slowed-down flood stays visible |
| `GET /api/summary/:nightId` | The night summary counted from the events (`YYYY-MM-DD`, a night runs 12:00 to 12:00 UTC; `latest`; `all`), plus `morning`: the Reporter's own `NW_RUNS_DIR/<night>/summary.json` once written (else `null`), which the morning report page shows instead of its own counts |
| `GET /api/health`, `GET /health` | Status, whether the database is open yet, latest event ID |

The API masks every string it sends (the last octet of an IPv4 address, everything after the second group of an IPv6 address) and hides secret-named fields; the screen masks again. For `decision_recorded` and `incident_opened` it adds the decision's and the incident's fixed columns (confidence, evidence, proposed action, subject) when the event does not carry them. For the wave labels it also adds the incident's `first_seen_ms`, `last_seen_ms` and its signals' `window_seconds` (and `last_seen_ms` to `incident_updated` and `incident_closed`): a wave runs from the start of Sentinel's window that first crossed a threshold to the last second of evidence, in the chart's log-time seconds, never at decision or event time.

Run it locally: `npm run dashboard` (builds the shared and dashboard workspaces, then serves the screen and the API on http://127.0.0.1:3003). Set `NW_DB_PATH` to the agents' database and `NW_RUNS_DIR` to their run folder (both are read from the `dashboard/` folder, so use absolute paths). For screen work, run the API and `npm run dev:web -w dashboard` (Vite on 127.0.0.1:5173, which forwards `/api`). In Docker, the `dashboard` service mounts the data volume read-only and is published on `127.0.0.1:3003` only.
