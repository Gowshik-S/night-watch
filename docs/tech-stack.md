# Tech stack

One language everywhere: **TypeScript on Node.js**. Omega's agents are written in TypeScript, so using it for the demo shop, trap and traffic script too keeps the whole project in one language and one test setup.

## Required by the hackathon

| Tool | Used for |
|---|---|
| **Tirion** | Writes all the code. Also runs headless (`tirion --prompt`) as the Fixer agent's worker |
| **SonarQube Cloud** | Checks the code. Its quality gate must pass on `main` |
| **Omega** (`@future-agi/omega-core`, `-sdk`, `-memory`) | Runs the agent team, hands work between agents, saves checkpoints and resumes after a crash |

## The full stack

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript | Required by Omega; one language for everything |
| Runtime | Node.js 22.18 or later | Omega's minimum (this Mac has Node 24) |
| AI model | Claude through the Anthropic API: a small, cheap model for Analyst, Commander and Reporter | Fast and cheap for many small decisions. Final choice in [decisions.md](decisions.md) |
| Agent output checks | Zod | Every AI answer must match a fixed shape, or it's rejected |
| Demo shop and trap app | Fastify | Small, fast, and logs one JSON line per request through its built-in logger (pino) |
| Night Watch's own records | SQLite through Node's built-in `node:sqlite` (`DatabaseSync`) | Incidents, actions, action IDs and decoy keys in one file. No database server to run, and no native module to build in Docker (Omega uses `node:sqlite` too). Rules in [data-model.md](data-model.md) |
| Omega checkpoints | Omega's own store on disk | Needed for the pull-the-plug test |
| Traffic script | Plain Node.js (`fetch`) with a concurrency cap | Same language, no extra tool |
| Dashboard | Vite, React, TypeScript, React Flow for the pipeline graph, a small chart library | Live 2D view for judges and the video. Details in [08-phase-dashboard.md](08-phase-dashboard.md) |
| Live updates | Server-Sent Events from a read-only Fastify endpoint | Simple one-way stream; the dashboard can't change anything |
| Tests | Vitest, with a coverage report | Fast; the coverage report is needed by SonarQube |
| Lint | ESLint | Catches problems before SonarQube does |
| Containers | Docker Compose | Judges run everything with one command |
| CI | GitHub Actions: lint, tests, SonarQube scan, gitleaks | Every push is checked the same way |
| Pull requests | GitHub CLI (`gh`) | The Judge opens pull requests and never merges |
| Secret scanning | gitleaks | No keys in the repo or its history |
| Morning report delivery | Discord webhook, email, dashboard or print | Open decision in [decisions.md](decisions.md) |

## How the parts talk to each other

1. The demo shop writes JSON request logs to a shared folder.
2. Sentinel reads those logs.
3. Responder sends limits to the demo shop through an **internal-only** endpoint protected by a token. The demo shop keeps limits in memory, each with an expiry.
4. Night Watch stores every incident and action in SQLite, so after a crash it knows what's already done.
5. The Fixer runs Tirion on a branch; the Judge runs tests, traffic replays and the SonarQube check, then uses `gh` to open a pull request.

## Deliberately left out

| Not using | Why |
|---|---|
| Redis or PostgreSQL | SQLite and in-memory limits are enough for a solo demo, with less to run overnight |
| Kubernetes | Docker Compose is enough, and judges can run it easily |
| 3D graphics | Doesn't earn points, costs time and adds SonarQube risk. Optional polish only at the very end |
| Python | Omega agents must be TypeScript; Python is only a client for Omega |
| k6 | QuillPrint's load tests used it, but a Node script keeps one language |

## Watch out for

- **Coverage:** SonarQube's default quality gate checks test coverage on new code. SonarQube Cloud's automatic analysis can't import coverage, so run the scan from GitHub Actions with the Vitest coverage report. Check the event's gate settings once the project is imported.
- **Pin versions:** Omega is very new and changes often. Pin exact versions in `package.json`.
- **Packages:** install Omega from `@future-agi`, never from `@omega`.
