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

The demo shop answers on <http://127.0.0.1:3000/health> and the dashboard on
<http://127.0.0.1:3003/health>. The trap has no published port: it sits on its own internal
network that only the demo shop can reach.

## Demo shop

A small print-shop API with fake, in-memory data (`demo-shop/`): `GET /health`, `GET /shops`,
`POST /auth/register`, `POST /auth/login`, `POST /upload` (PDF only, size-limited, deliberately
expensive) and `POST /orders`.

It writes one JSON line per request to `$NW_LOG_DIR/requests.jsonl` (rotated by size), with `ts`,
`seq`, `visitor_id`, `address`, `method`, `path`, `status`, `duration_ms`, `req_bytes`,
`res_bytes`, `user_agent_class` and `outcome`. The schema is `requestLogLineSchema` in `shared/`.
App logs go to stdout and are kept apart from the request log.

An internal-only limits API (`PUT`/`DELETE /internal/limits/:visitorId`, `GET /internal/limits`)
listens on its own port (`NW_INTERNAL_PORT`, default 3100), which is never published to the host.
It needs `Authorization: Bearer $NW_INTERNAL_TOKEN` and stays off unless the token is set. Every
limit expires; `slow_down` answers 429 with `Retry-After`; repeating an `action_id` does nothing.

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

Patterns: `student-rush`, `bot-flood`, `scanner`, `password-guessing` and `quiet`. Safety: a
global requests-per-second cap (default 20), a total request cap (default 5000), a concurrency
cap, a clean stop on Ctrl-C or SIGTERM, and it refuses targets that aren't local unless you pass
`--allow-remote`. It writes `$NW_LOG_DIR/traffic-truth.jsonl` (one line per wave, with the
expected verdict) for scoring the agents later. The agents must never read that file.

All fake addresses come from the documentation ranges (192.0.2.0/24, 198.51.100.0/24,
203.0.113.0/24).

## Commands

| Command                | What it does                                                     |
| ---------------------- | ---------------------------------------------------------------- |
| `npm run build`        | Compiles every workspace to its `dist/` folder                   |
| `npm run typecheck`    | Type-checks every workspace, tests included                      |
| `npm run lint`         | ESLint with type-aware typescript-eslint rules                   |
| `npm test`             | Vitest with V8 coverage; the lcov report is `coverage/lcov.info` |
| `npm run format:check` | Prettier check                                                   |
| `docker compose up`    | Builds and runs the demo shop, trap, agents and dashboard        |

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
