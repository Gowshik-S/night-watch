# Night Watch

A team of AI agents, built on Omega, that guards a website overnight. It tells attacks from real
rushes, traps attackers, has Tirion fix the weak spot they hit, and writes a morning report.

**Status: work in progress.** Phase 2 is done: the demo print shop and the traffic generator work.
The agents, trap and dashboard are still placeholders that later phases fill in.

## Setup

Needs Node.js 22.18 or later and Docker.

```bash
npm ci
cp .env.example .env   # then fill in the values
docker compose up
```

The demo shop answers on <http://127.0.0.1:8080/health> (set `NW_SHOP_HOST_PORT` to use another
host port) and the dashboard on <http://127.0.0.1:3003/health>. The trap has no published port: it
sits on its own internal network that only the demo shop can reach. Set `NW_INTERNAL_TOKEN` to the
output of `openssl rand -hex 32`: shorter values and placeholders are refused, and the limits API
then stays off.

## Demo shop

A small print-shop API with fake, in-memory data (`demo-shop/`): `GET /health`, `GET /shops`,
`POST /auth/register`, `POST /auth/login`, `POST /upload` (PDF only, size-limited, deliberately
expensive) and `POST /orders`.

It writes one JSON line per request, with `ts`, `boot_id`, `seq`, `visitor_id`, `address`,
`method`, `path`, `status`, `duration_ms`, `req_bytes`, `res_bytes`, `user_agent_class` and
`outcome`. The schema is `requestLogLineSchema` in `shared/`. `boot_id` is random per start and
`seq` counts within it, so `(boot_id, seq)` is unique even across restarts. App logs go to stdout
and are kept apart from the request log. Health checks from the machine itself (the Docker
healthcheck) are neither logged nor limited, and `/health` reports `boot_id` and the log's health.
Requests without a usable `X-Visitor-Id` get an ID of their own connection, never a shared one.

The log is a series of segments that are never renamed: `$NW_LOG_DIR/requests-<boot_id>-<n>.jsonl`,
where `n` keeps counting across restarts. A full segment is fsynced and closed and the next `n` is
created; every start begins a new segment. Sentinel reads in (segment, byte offset) order, moves on
only after finishing a segment, saves its position with the incidents in one transaction, and skips
any `(boot_id, seq)` it already counted. Retention: `NW_LOG_MAX_BYTES` (64 MiB) per segment and
`NW_LOG_MAX_FILES` (21) segments, about 1.3 GiB, sized so a 6-hour night at the traffic
generator's hard cap (100 requests/s, 512 bytes budgeted per line, about 1.1 GB) fits; see
`shared/src/capacity.ts`. A failed write starts a fresh segment and logging carries on.

The shop protects itself: request and idle-connection timeouts, at most 8 uploads and 4 password
hashes at once (more get 503 with `Retry-After`), and `HOST` defaults to 127.0.0.1 outside Docker.

An internal-only limits API (`PUT`/`DELETE /internal/limits/:visitorId`, `GET /internal/limits`,
`GET /internal/limits/by-action/:actionId`) listens on its own port (`NW_INTERNAL_PORT`, default
3100), never published to the host; in Docker it listens only on the `control` network, which only
the demo shop and the agents join. It needs `Authorization: Bearer $NW_INTERNAL_TOKEN`. Every answer
carries the shop's `boot_id`. Every limit expires; `slow_down` answers 429 with `Retry-After`;
repeating an `action_id` does nothing and reports its state (`active`, `expired`, `removed`,
`replaced` or `unknown`), also after it expired. Limits live in memory: when the Responder sees a new
`boot_id`, it applies every still-valid limit again with its own `action_id` and records it.

> **Warning: demo only.** The shop takes the visitor ID from the `X-Visitor-Id` header and the
> shared address from `X-Address-Group`, so the traffic script can act as many visitors. Never
> trust headers like these in a real app: any client can send any value. Use the real connection
> address (behind a trusted proxy) instead.

## Traffic generator

```bash
npm run build
node traffic/dist/main.js --pattern student-rush --duration 120 --seed 1
node traffic/dist/main.js --schedule --duration 21600 --intensity 3   # a random 6-hour night
node traffic/dist/main.js --help
```

Patterns: `student-rush`, `bot-flood`, `scanner`, `password-guessing` and `quiet`. The default
target is `http://127.0.0.1:8080` (the Compose port). Safety: a global requests-per-second cap
(default 50, at most 100), a total request budget (by default the whole planned run plus 10%; an
explicit `--max-requests` below the plan prints a warning, or refuses to start with `--strict`), a
concurrency cap, and Ctrl-C or SIGTERM stops at once, aborting requests in flight. The target must
resolve only to loopback addresses (127.0.0.0/8 or ::1), except the Docker service name
`demo-shop` or with `--allow-remote`, and the resolved address is pinned for the whole run so DNS
rebinding can't move it.

It writes `$NW_TRUTH_DIR/traffic-truth.jsonl` (default `runs/truth/`, never inside `NW_LOG_DIR`): a
`started` line when each wave starts and an `ended` line when it ends, with a random `run_id`, the
visitors that really sent requests and the expected verdict, for scoring the agents later. The
agents must never read that file.

All fake addresses come from the documentation ranges (192.0.2.0/24, 198.51.100.0/24,
203.0.113.0/24); every wave gets its own addresses from all three ranges, and some floods and
scanners send browser user agents, so no single trivial rule tells attacks from rushes.

## Commands

| Command                | What it does                                                     |
| ---------------------- | ---------------------------------------------------------------- |
| `npm run build`        | Compiles every workspace to its `dist/` folder                   |
| `npm run typecheck`    | Type-checks every workspace, tests included                      |
| `npm run lint`         | ESLint with type-aware typescript-eslint rules                   |
| `npm test`             | Vitest with V8 coverage; the lcov report is `coverage/lcov.info` |
| `npm run format:check` | Prettier check                                                   |
| `docker compose up`    | Builds and runs the demo shop, trap, agents and dashboard        |
| `npm run night`        | Shop and trap in Docker, agents on the host with the Fixer on    |

## Night runs with the Fixer

`docker compose up` runs the agents in Docker for detection and response only: the Fixer is off
there (`NW_FIXER_ENABLED=false`, logged at start-up as `fixer disabled`), because it starts the
`tirion` CLI, which is signed in on the host. `npm run night` starts the demo shop and the trap in
Docker (with `docker-compose.night.yml`: request logs in `runs/night/logs`, and the token-protected
limits API on 127.0.0.1 only) and runs the agents on the host with the Fixer on. When an attack hits
a weak spot, the Fixer runs Tirion headless in a git worktree
`../night-watch-fixes/<db-id>-<incident>` on branch `fix/nw-<db-id>-incident-<incident>` (`<db-id>`
is a random id stored in the database); the Judge (plain code) runs lint, typecheck, tests and
build on a clean checkout of the fix, replays the attack (must be refused) and a recorded student
rush (must still succeed), then pushes the branch and opens a pull request. Nothing is ever merged
automatically. Tirion can read and write anything your user can, so keep `.env` outside the
repository for night runs (`NW_ENV_FILE=/path/to/night.env npm run night`).

The demo shop's weak spots (no failed-login lockout, no per-visitor limit on sign-ups, no
per-visitor upload quota) are real gaps in how the shop was first written, left in on purpose for
the Fixer; none was planted as a fake bug. See
[docs/06-phase-fixer-judge.md](docs/06-phase-fixer-judge.md).

## Layout

| Folder       | What it holds                                          |
| ------------ | ------------------------------------------------------ |
| `agents/`    | The Omega agent team                                   |
| `demo-shop/` | The small print-shop app the agents guard (fake data)  |
| `trap/`      | The fake admin app, in its own locked-down container   |
| `traffic/`   | Rush, bot flood, scanner and password-guessing traffic |
| `dashboard/` | The live, read-only view of the agents working         |
| `shared/`    | Code used by more than one workspace                   |

## Tools used

- **Tirion** (main tool): writes the code, and later runs as the Fixer agent's worker.
- **Omega** (`@future-agi/*`): runs the agent team, hand-offs and crash-safe checkpoints.
- **SonarQube Cloud**: checks every push; its quality gate must pass on `main`.
- **Claude**: planning and review.

## Docs

The plan, phase by phase, is in [docs/](docs/README.md).

## License

[Apache-2.0](LICENSE)
