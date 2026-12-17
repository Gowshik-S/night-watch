# Night Watch

A team of AI agents, built on Omega, that guards a website overnight. It tells attacks from real
rushes, traps attackers, has Tirion fix the weak spot they hit, and writes a morning report.

**Status: work in progress.** This is the project skeleton (phase 1). The agents, demo shop, trap,
traffic script and dashboard are placeholders that later phases fill in.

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
