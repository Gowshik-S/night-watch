# Notes for the agent

Night Watch: a team of Omega agents that guards a website overnight, tells attacks from real rushes, traps attackers, has Tirion fix the weak spot, and writes a morning report. Entry for the WeMakeDevs Night Shift hackathon.

## Read first

- `docs/README.md` for the phases, then the phase file you are working on (`docs/0N-phase-*.md`). Its "Done when" list is the acceptance test.
- `docs/tech-stack.md` and `docs/data-model.md` before adding a dependency or touching the database.
- Omega reference (read-only, not ours, git-ignored): `.reference/omega/`. Use its `docs/public-docs/` and `examples/cookbook/` (39 crash-safe workflow, 41 nightly agent, 45 triage handoff, 46 planner/solver/verifier, 52 CLI subagents). Also read the installed packages in `node_modules/@future-agi/`. Never guess Omega APIs: check them there.

## Stack and layout

- TypeScript (strict) on Node.js 22.18+, ES modules, npm workspaces.
- Workspaces: `agents/`, `demo-shop/`, `trap/`, `traffic/`, `dashboard/`, and `shared/` for code used by more than one.
- Fastify for HTTP, Zod for every AI output and external input, Node's built-in `node:sqlite` (`DatabaseSync`) for SQLite (no native module), Vitest for tests, ESLint (flat config).
- Omega packages come only from `@future-agi/*`. Never install anything from the `@omega` scope. Pin exact versions.

## Commands (keep these working)

- `npm run build`, `npm run lint`, `npm test` (Vitest with coverage), `npm run typecheck`.
- `docker compose up` runs everything.
- Run lint, typecheck and tests before you say a task is done, and fix what fails.

## Rules

- AI agents only recommend. Plain code takes every action. Every limit and trap has an expiry.
- Every step that changes something must be safe to run twice (action IDs, one branch per incident, check before creating a pull request).
- SQLite rules in `docs/data-model.md` are mandatory: WAL, `synchronous=FULL`, `foreign_keys=ON`, `STRICT` tables, append-only `events`, sequence-number order, cursor saved in the same transaction as the incident.
- Tests must run offline with no API key: use Omega's offline/echo or scripted model for tests.
- Never commit secrets, `.env`, keys or tokens. Read config from environment variables and keep `.env.example` up to date.
- No real customer data, real IP addresses or QuillPrint code anywhere. The demo shop is new code with fake data.
- Keep each file focused and small; put data logic in pure, tested functions so SonarQube coverage passes.
- Never weaken lint rules, tests or the SonarQube quality gate to make something pass.
- Commit messages: one line in the imperative, under 72 characters, then an optional body. Do not add AI co-author trailers.
- Do not push, open pull requests or change GitHub settings unless the task says so.
