# Phase 1: Setup

## Goal

Every tool and account is ready, and Tirion can build code that SonarQube checks.

## What to build

Nothing yet. This phase is accounts, installs and an empty repo.

## Steps

### Accounts (only I can do these)

1. Register for Night Shift on the WeMakeDevs page with my WeMakeDevs account.
2. Sign up for **SonarQube Cloud** with my GitHub account. It is free for public projects.
3. Star the Omega repo on GitHub (enters the HomeView draw).

### Tirion

1. Install Tirion (macOS):
   ```bash
   curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh
   ```
2. Open Tirion and choose a model provider: an Anthropic API key, a Claude plan, or a local model. Model usage is paid by me unless it's local.
3. Turn off usage telemetry if wanted: set `enabled = false` under `[telemetry]` in `$TIRION_HOME/config/user-settings.toml`.

### Omega

1. Omega needs Node.js 22.18 or later (this Mac has Node 24).
2. Install Omega **inside the project folder**, not globally. The global install failed because `/usr/local` isn't writable, and admin rights must not be used:
   ```bash
   npm install @future-agi/omega @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory
   ```
   Then run the CLI with `npx omega`.
3. Never install anything from the `@omega` npm scope. The real packages are under `@future-agi`.
4. Run `npx omega setup` to connect a model.

### Repo and SonarQube

1. Create a public GitHub repo (name decided in [decisions.md](decisions.md)) with an open-source license (Apache-2.0 or MIT), a README and a `.gitignore` that covers `.env`.
2. In SonarQube Cloud, import the repo.
3. Connect Tirion to SonarQube: run `/config vortex` in the Tirion terminal app (or Config, then Vortex, in the desktop app), sign in and pick the project.
4. Check that my SonarQube organization offers Vortex. If it doesn't, Tirion's built-in checks won't run, so ask in the Tirion help channel on the WeMakeDevs Discord.

## Done when

- [ ] Registered for Night Shift
- [ ] Tirion opens and answers using my chosen model
- [ ] `npx omega --version` works inside the project
- [ ] The public repo exists with a license and README
- [ ] SonarQube Cloud analyses the repo and the quality gate passes on `main`
- [ ] Tirion shows a "Vortex" row when it finishes a small task

## Starter prompt for Tirion

Use the event's setup prompt, adjusted for this project:

> Create a new Node.js TypeScript project for an Omega agent team called Night Watch. Install @future-agi/omega-core, @future-agi/omega-sdk and @future-agi/omega-memory from npm (never install anything from the @omega scope). Use github.com/future-agi/omega as the reference, especially examples/cookbook/39-crash-safe-workflow, 41-nightly-scheduled-agent, 45-triage-handoff-desk and 52-supervise-cli-subagents. Set up the folders agents/, demo-shop/, trap/, traffic/ and runs/. Add a README with setup steps, a .env.example file and a docker-compose.yml. Plan first, then build, and keep the SonarQube checks passing.

## Watch out for

- No code or SonarQube project may be created before the hackathon starts.
- Never commit `.env`, API keys or the SonarQube token.
- Omega is very new and changes often. Pin exact package versions in `package.json`.
