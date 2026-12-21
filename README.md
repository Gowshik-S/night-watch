# Night Watch

A team of AI agents, built on Omega, that guards a website overnight. It tells attacks from real
rushes, slows attackers down or traps them, has Tirion fix the weak spot they hit, and writes an
honest morning report. Built for the WeMakeDevs **Night Shift** hackathon.

**The problem.** When traffic suddenly jumps, it is either an attack (bots flooding pages,
guessing passwords, scanning for secret files) or a real rush (a whole class uploading assignments
before a deadline, often from one shared college Wi-Fi address). At first the two look the same,
and simple protection blocks the real users too. Night Watch makes that call and only takes safe
actions that expire on their own.

## The agent team

```mermaid
flowchart LR
  shop[Demo shop request log] --> S[Sentinel<br/>plain code]
  S -- incident --> A[Analyst<br/>AI: attack, rush or unclear]
  A -- verdict and evidence --> C[Commander<br/>AI inside fixed rules]
  C -- one action from a fixed list --> R[Responder<br/>plain code]
  R -- slow down or trap, always with an expiry --> shop
  C -- request_fix --> F[Fixer<br/>runs Tirion headless]
  F -- fix and a test, checked by Vortex --> J[Judge<br/>plain code]
  J -- tests, attack replay, rush replay --> PR[Pull request<br/>never merged by Night Watch]
  PR --> Q[SonarQube quality gate<br/>CI check]
  Q -- passed or failed --> J
  S & R & J & Q -.events.-> Rep[Reporter<br/>AI, fact-checked]
  Rep --> M[Morning report and night-shift log]
```

Omega agents hand every code change to Tirion, and nothing merges until SonarQube passes it: the
Fixer gives the weak spot and the evidence to Tirion, the Judge only opens a pull request when the
tests and both replays pass, and the fix only counts once the `SonarQube quality gate` check on
that pull request has passed. A person merges.

| Agent     | Uses AI?                | Job                                                                        |
| --------- | ----------------------- | -------------------------------------------------------------------------- |
| Sentinel  | No                      | Reads the request log, raises an incident when something looks unusual     |
| Analyst   | Yes                     | Decides attack, real rush or unclear, with evidence                        |
| Commander | Yes, inside fixed rules | Picks one action: watch, slow down, trap, request a fix, or hand it to you |
| Responder | No                      | Carries the action out; every limit expires                                |
| Fixer     | Tirion                  | Writes the code fix and a test for the attacked weak spot                  |
| Judge     | No                      | Checks the fix, opens a pull request, reads the quality gate, never merges |
| Reporter  | Yes                     | Writes the morning report; every number is checked against the data        |

Every workflow step is checkpointed in SQLite through Omega, so a crash resumes from the last saved
step. Without an API key, or when a model answer fails its checks, the agents use rule-based
answers and say so.

## Quick start

**Prerequisites:** Node.js 22.18 or later, Docker with Compose, and `openssl` (for the token).

```bash
git clone <this repository> night-watch && cd night-watch
npm ci
cp .env.example .env
```

Edit `.env`. Only these matter for a first run:

| Variable            | Required?   | What to put there                                                                            |
| ------------------- | ----------- | -------------------------------------------------------------------------------------------- |
| `NW_INTERNAL_TOKEN` | Yes         | The output of `openssl rand -hex 32`. With the placeholder the Responder cannot apply limits |
| `NW_TIMEZONE`       | Recommended | Your IANA time zone, such as `Asia/Kolkata` (default `UTC`). Every log time uses it          |
| `ANTHROPIC_API_KEY` | No          | Turns on the AI agents. Without it decisions are rule-based and the report uses its template |
| `NW_NIGHT_END`      | No          | Local `HH:MM` when the night ends and the report is written (for example `06:30`)            |

Every other setting has a default and is explained in [.env.example](.env.example).

Start everything (demo shop, trap, agents, dashboard):

```bash
docker compose up --build
```

Send traffic from another terminal (the target defaults to the shop on `http://127.0.0.1:8080`):

```bash
npm run build
node traffic/dist/main.js --pattern bot-flood --duration 120 --seed 1
node traffic/dist/main.js --pattern student-rush --duration 120 --seed 2
node traffic/dist/main.js --schedule --duration 21600 --intensity 3   # a random 6-hour night
```

Patterns: `student-rush`, `bot-flood`, `scanner`, `password-guessing` and `quiet`
(`node traffic/dist/main.js --help` lists every option).

Open the dashboard on <http://127.0.0.1:3003>. It is read only: **Live** shows which agent has each
incident, **Morning report** the night's numbers, and **Night shift** the night-shift log.

Write the morning report (the agents also write it themselves when the night ends). In Docker the
database lives in the `data` volume, so run it inside the agents container:

```bash
docker compose exec agents node agents/dist/report/cli.js --night YYYY-MM-DD
docker compose exec agents node agents/dist/night-shift/cli.js --night YYYY-MM-DD
```

With the agents on the host (as with `npm run night`) the same two are
`npm run report -- --night YYYY-MM-DD` and `npm run night-log -- --night YYYY-MM-DD`. The night id
is the local date the night started on (a night runs from `NW_NIGHT_CUTOFF`, default 12:00, to the
same time the next day). The output is `runs/<night-id>/morning-report.md`, `summary.json` and
`night-shift.log` (in Docker under `/var/lib/night-watch/runs`, in the `data` volume).

### The night-shift log

Beside the detailed run log (`runs/<night-id>/night-watch.log`), the agents keep
`runs/<night-id>/night-shift.log`: one short line per meaningful moment, in `NW_TIMEZONE`.

```text
02:14  sentinel     flood from 1 visitor, 41 req/s
02:14  analyst      attack: flood (90% sure)
02:14  commander    slow down 1 visitor for 5 min
02:14  responder    slowed v-8a3a for 5 min
03:13  system       picked up again from step 2 of 4 (incident 7)
04:26  fixer        tirion fixed the login lockout (PR #12)
05:47  sonarqube    quality gate: PASSED
06:30  report       morning report sent (discord)
```

It is built only from the database's append-only `events` table, with addresses masked and no
secrets copied. It is append-only and crash-safe: it remembers the last event it wrote, so a
restart never duplicates a line. It is shown at the top of the morning report and in the dashboard.

## The SSH watch

On a public cloud server, port 22 can be a decoy (`ssh-trap/`) while the real sshd is reachable only
over Tailscale. The decoy looks like OpenSSH on an Ubuntu 24.04 web server: a stable host key, a
few weak passwords that let bots "in", and a fake shell with an in-memory filesystem and canary
secrets, where downloads time out and nothing is ever run, fetched or written. Night Watch reads its
log, raises `ssh_guessing`, `ssh_intrusion` and `ssh_scan` incidents, and plain-code rules block the
address at the decoy (60 minutes for an intruder, 30 for a guesser, longer for repeat offenders, up
to 6 hours), kick its sessions, and lock the decoy down for 10 minutes when several intruders get in
at once. Every block expires on its own; Tailscale, loopback and private addresses are never
blocked.

```bash
docker compose up ssh-trap                         # decoy on 127.0.0.1:2222
node traffic/dist/main.js --pattern ssh-intruder   # drill: log in and type a few commands
# On the cloud server (real sshd moved to Tailscale first):
docker compose -f docker-compose.yml -f docker-compose.server.yml up -d
```

Details, limits and the control API: [docs/12-phase-ssh-watch.md](docs/12-phase-ssh-watch.md).

## Try the pull-the-plug test yourself

One command, no Docker and no API key:

```bash
npm run demo:pull-the-plug
```

It starts the demo shop and the agents, sends a bot flood, kills the agents with `kill -9` in the
middle of an incident (during step 2 of 4, the decision), starts them again and prints what the
logs say. A real run printed (timestamps shortened):

```text
>>> what the run log says (runs/pull-the-plug/night-watch.log):
... INFO  night watch started (pid 46226)
... ERROR detected that night watch was stopped without a clean shutdown (pid 46223, ...); 1 incident were in the middle of their workflow
... INFO  incident 1 was stopped at step 2 of 4 (decide)
... INFO  incident 1: picked up again from step 2 of 4 (decide)
... INFO  incident workflow finished {"incident":1,"status":"succeeded",...}
... INFO  night watch stopped cleanly (pid 46226)

>>> the night-shift log (runs/pull-the-plug/night-shift.log):
18:36  system       process started
18:36  sentinel     flood from 1 visitor, 9.8 req/s
18:36  system       process started, 1 job left unfinished
18:36  system       found the last run stopped mid-job: incident 1 at step 2 of 4
18:36  system       picked up again from step 2 of 4 (incident 1)
18:36  analyst      attack: flood (75% sure)
18:36  commander    slow down 1 visitor for 5 min
18:36  responder    slowed v-2636 for 5 min
18:36  system       process stopped cleanly
```

The finished first step (the analysis) is not run again, and the limit is applied once. With
Docker you can do the same by hand: `docker compose kill -s SIGKILL agents` while an incident is
open, then `docker compose start agents`, and watch the dashboard's banner change from "Stopped at
step X of Y" to "Picked up again from step X of Y".

## Night runs with the Fixer

`docker compose up` runs the agents for detection and response only: the Fixer is off there
(`fixer disabled` at start-up), because it runs the `tirion` CLI, which is signed in on the host.
For a full night:

```bash
NW_ENV_FILE=/path/outside/the/repo/night.env npm run night
```

**What it needs:** `tirion` on your `PATH` and signed in, with Vortex set up (the `TIRION_VORTEX_*`
variables; when `tirion vortex status` fails, fixes are skipped and recorded), `gh` signed in with
rights to push branches and open pull requests, and a git remote (`NW_GIT_REMOTE`, default
`origin`). It starts the demo shop and the trap in Docker and runs the agents on the host with the
Fixer on. Tirion can read and write anything your user can, so keep the env file outside the
repository.

**What it opens:** when an attack hits one of the shop's weak spots, the Fixer runs Tirion headless
in a git worktree `../night-watch-fixes/<db-id>-<incident>` on branch
`fix/nw-<db-id>-incident-<incident>`. The Judge runs lint, typecheck, tests and build on a clean
checkout of the fix, replays the attack (it must now be refused) and a recorded student rush (it
must still succeed), then pushes the branch and opens one pull request per incident. It then waits
for the pull request's `SonarQube quality gate` check (`NW_SONAR_CHECK`); a failed gate fails the
fix. Nothing is ever merged automatically. Tirion runs are capped (`NW_FIXER_MAX_RUNS` per night,
`NW_FIXER_RETRIES` per incident) and each one has a timeout.

## How Tirion and SonarQube were used

- **Tirion wrote the code.** The project was built with Tirion as the main coding tool, phase by
  phase, from the plans in [docs/](docs/README.md).
- **The Fixer runs Tirion headless** (`tirion --prompt ... --format result-json
--prompt-permission-mode fail-on-ask --timeout ...`) through Omega's command subagent runner, so
  an unattended run never waits for a person.
- **Vortex checks Tirion's changes.** Tirion's SonarQube connection checks the files it changed and
  fixes what it finds, before the Judge sees the fix.
- **CI waits for the quality gate.** The `SonarQube quality gate` job in
  [.github/workflows/ci.yml](.github/workflows/ci.yml) runs on every push and pull request, scans
  with `-Dsonar.qualitygate.wait=true` and fails when SonarQube Cloud's gate fails. The Judge reads
  that check on its own pull requests. Without `SONAR_TOKEN` the job is skipped and the Judge
  records the gate as "not configured", never as passed.
- Commits where SonarQube issues were found and fixed: _links to be added_.

## Safety rules

- **AI recommends, plain code acts.** The Analyst, Commander and Reporter only produce checked
  JSON. The Responder, the Judge and the Fixer's git and GitHub steps are plain code with fixed
  rules, so a wrong AI answer cannot cause damage by itself.
- **Every limit expires.** Slow-downs and traps carry an expiry, and real customers are never
  blocked for good. Every action has an id, so running a step twice does nothing new.
- **Never merges.** Night Watch opens pull requests; a person reviews and merges them.
- **Trap isolation.** The fake admin app runs in its own locked-down container on an internal
  network that only the demo shop can reach, with no published port. Credentials it records are
  redacted twice.
- **Local only.** Every port is published on 127.0.0.1 only, the traffic generator refuses targets
  that are not loopback (unless given `--allow-remote`), and the dashboard has no write routes. The
  one exception is the decoy SSH server, which `docker-compose.server.yml` publishes as port 22; its
  control API stays on the internal network, and SSH drills only go to loopback or private targets.
- **The SSH decoy runs nothing.** Every command an intruder types is answered by a pure function
  over an in-memory filesystem; passwords are logged only as a length and a salted hash, and
  usernames and commands reach the models only as short, escaped, untrusted data.

## Honesty notes

- **The attacks are planned drills** generated by our own traffic script (`traffic/`) against our
  own demo shop. No real site was attacked and no real visitors are involved. On a public server the
  SSH decoy sees real internet bots; the morning report masks their addresses.
- **The data is fake.** All addresses come from the documentation ranges (192.0.2.0/24,
  198.51.100.0/24, 203.0.113.0/24) and the shop's data is generated in memory.
- **The demo shop's weak spots are intentional**: no failed-login lockout, no per-visitor limit on
  sign-ups and no per-visitor upload quota. They are real gaps in how the shop was first written,
  left in on purpose so the Fixer has something honest to fix. See
  [the list of weak spots](docs/06-phase-fixer-judge.md#known-weak-spots-in-the-demo-shop-intentional-for-the-fixer).
- **Not tested live by the test suite:** Discord delivery and the Fixer's push and pull request
  are tested against stand-ins, not the real services. The quality gate result on a real pull
  request depends on the repository's SonarQube Cloud setup (`SONAR_TOKEN`, `SONAR_ORGANIZATION`,
  `SONAR_PROJECT_KEY`).

## Tools used

- Tirion (main tool): wrote the code, and runs headless as the Fixer agent's worker.
- Omega (`@future-agi/*`): runs the agent team, the hand-offs and the crash-safe checkpoints.
- SonarQube Cloud: checks every push and pull request; its quality gate must pass on `main`.
- Claude: planning and review

## Known limits

- One machine, one database: SQLite with a single writing process (see
  [docs/data-model.md](docs/data-model.md)).
- The demo shop trusts the `X-Visitor-Id` and `X-Address-Group` headers so the traffic script can
  act as many visitors. A real app must use the real connection address.
- Limits live in the demo shop's memory; after a shop restart the Responder applies them again.
- The Fixer only works on the three known weak spots, needs `tirion` and `gh` on the host, and does
  not run inside Docker.
- Email delivery of the report is not built (only the file and Discord).
- The Key Keeper (key rotation, phase 10) is a stretch goal and is not built.

## Commands

| Command                                  | What it does                                                     |
| ---------------------------------------- | ---------------------------------------------------------------- |
| `docker compose up`                      | Builds and runs the shop, trap, ssh-trap, agents and dashboard   |
| `npm run night`                          | Shop and trap in Docker, agents on the host with the Fixer on    |
| `npm run demo:pull-the-plug`             | The crash test: kill the agents mid-incident, then resume        |
| `npm run report -- [--night YYYY-MM-DD]` | Writes the morning report (agents on the host)                   |
| `npm run night-log -- [--night <id>]`    | Rewrites the night-shift log from the events table               |
| `npm run dashboard`                      | Runs the read-only dashboard on the host                         |
| `npm run build`                          | Compiles every workspace to its `dist/` folder                   |
| `npm run lint`                           | ESLint with type-aware typescript-eslint rules                   |
| `npm run typecheck`                      | Type-checks every workspace, tests included                      |
| `npm test`                               | Vitest with V8 coverage; the lcov report is `coverage/lcov.info` |
| `npm run format:check`                   | Prettier check                                                   |

## Layout and docs

| Folder       | What it holds                                          |
| ------------ | ------------------------------------------------------ |
| `agents/`    | The Omega agent team                                   |
| `demo-shop/` | The small print-shop app the agents guard (fake data)  |
| `trap/`      | The fake admin app, in its own locked-down container   |
| `ssh-trap/`  | The decoy SSH server and its block and lockdown API    |
| `traffic/`   | Rush, bot flood, scanner and password-guessing traffic |
| `dashboard/` | The live, read-only view of the agents working         |
| `shared/`    | Code used by more than one workspace                   |
| `runs/`      | Run logs, night-shift logs and morning reports         |

The plan, phase by phase, is in [docs/](docs/README.md): [overview](docs/00-overview.md),
[demo world](docs/02-phase-demo-world.md), [crash safety](docs/04-phase-crash-safety.md),
[trap](docs/05-phase-trap.md), [Fixer and Judge](docs/06-phase-fixer-judge.md),
[morning report](docs/07-phase-reporter.md), [dashboard](docs/08-phase-dashboard.md),
[night runs](docs/09-phase-night-runs.md), [SSH watch](docs/12-phase-ssh-watch.md),
[data model](docs/data-model.md) and
[tech stack](docs/tech-stack.md).

## License

[Apache-2.0](LICENSE)
