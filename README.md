# Night Watch

A team of AI agents, built on Omega, that guards a website overnight. It tells attacks from real
rushes, slows attackers down or traps them, has Tirion fix the weak spot they hit, and writes an
honest morning report. Built for the WeMakeDevs **Night Shift** hackathon.

**[Watch the demo video](https://youtu.be/Cu7S6fLfARk)** (2 min 55 s)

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
  F -- fix and a test --> J[Judge<br/>plain code]
  J -- tests, attack replay, rush replay --> PR[Pull request<br/>never merged by Night Watch]
  PR --> Q[SonarQube quality gate<br/>CI check]
  Q -- passed or failed --> J
  S & R & J & Q -.events.-> Rep[Reporter<br/>AI, fact-checked]
  Rep --> M[Morning report and night-shift log]
```

Omega agents hand every code change to Tirion, and nothing merges until SonarQube passes it: the
Fixer gives the weak spot and the evidence to Tirion, the Judge only opens a pull request when the
tests and both replays pass, and the fix only counts once the `SonarQube quality gate` check on
that pull request has passed. A GitHub rule on `main` requires that check too. A person merges.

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
| `NW_MODEL`          | No          | `claude-code:claude-sonnet-5-5` runs the agents on your Claude plan through Claude Code      |
| `NW_NIGHT_END`      | No          | Local `HH:MM` when the night ends and the report is written (for example `06:30`)            |

Every other setting has a default and is explained in [.env.example](.env.example).

**Claude plan instead of an API key:** `NW_MODEL=claude-code:claude-sonnet-5-5` makes the Analyst,
Commander and Reporter call the `claude` CLI (Claude Code), which must be on your `PATH` (or at
`NW_CLAUDE_BIN`) and signed in. No API key is needed or passed on: each call runs `claude -p` in an
empty temporary folder with no tools, settings or MCP servers, the prompt on stdin and only a few
basic variables (`HOME`, `USER`, `LANG` and the like) in its environment. Omega still validates every
answer and the call caps still apply. Set `NW_MODEL_TIMEOUT_MS=90000` with it. At start-up the log
says `model via Claude Code sign-in`; without the CLI, or when a call fails (not signed in, a usage
limit, a timeout), the rule-based answer is used and the morning report says why. The Docker agents
have no `claude` CLI, so there it falls back to rules: use it with `npm run night`.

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

## Morning report by email (Microsoft Graph)

The morning report can also arrive as an HTML email, sent through Microsoft Graph with nothing but
Node's own `fetch`. The email carries the headline, What happened, What went wrong, Server cost
saved, Needs you, Crash and resume, Cost of the night and the first 12 rows of the timeline, with
addresses masked as in the report. The only links are the report's own GitHub pull request links.
It is sent at most once per night, like the Discord message: each send is recorded in
`report_deliveries`, an interrupted one counts as uncertain and is sent again later marked as a
possible duplicate, and the night-shift log says `morning report emailed to g…@example.com` or
`email failed: <reason>`. The client secret and tokens are never logged, shown in an error or
written to a report.

With only `NW_REPORT_EMAIL_TO` set, email is skipped ("not configured") and nothing fails. Pick one
of two sign-in modes.

### App-only (work or school Microsoft 365, unattended, recommended)

1. In the [Microsoft Entra admin center](https://entra.microsoft.com), open **App registrations**
   and choose **New registration**. Name it (for example `Night Watch mailer`), pick **Accounts in
   this organizational directory only**, leave the redirect URI empty and choose **Register**.
2. On the app's **Overview**, copy the **Application (client) ID** into `NW_GRAPH_CLIENT_ID` and the
   **Directory (tenant) ID** into `NW_GRAPH_TENANT_ID`.
3. Under **API permissions**, choose **Add a permission**, **Microsoft Graph**, **Application
   permissions**, tick **Mail.Send** and add it. Then choose **Grant admin consent for <your
   tenant>** (an administrator must do this). The status must turn to "Granted".
4. Under **Certificates & secrets**, choose **New client secret**, pick an expiry and copy its
   **Value** (not the Secret ID) into `NW_GRAPH_CLIENT_SECRET`. It is shown only once; note the
   expiry date, since sending stops when it expires.
5. Set `NW_REPORT_EMAIL_FROM` to the mailbox that sends the report (its user principal name; a
   shared mailbox works) and `NW_REPORT_EMAIL_TO` to one or more addresses, comma-separated.
6. Recommended: Mail.Send as an application permission may send as **any** mailbox in the tenant.
   Limit the app to the one sending mailbox with an Exchange Online application access policy. Put
   the mailbox in a mail-enabled security group, then in Exchange Online PowerShell run:

   ```powershell
   New-ApplicationAccessPolicy -AppId <client id> -PolicyScopeGroupId night-watch-senders@contoso.com -AccessRight RestrictAccess -Description "Night Watch sends only as its own mailbox"
   Test-ApplicationAccessPolicy -Identity night-watch@contoso.com -AppId <client id>
   ```

   The policy can take a while to apply. (Microsoft now also offers RBAC for Applications in
   Exchange Online for the same purpose.)

```bash
NW_REPORT_EMAIL_TO="you@contoso.com,ops@contoso.com"
NW_REPORT_EMAIL_FROM=night-watch@contoso.com
NW_GRAPH_TENANT_ID=<directory (tenant) id>
NW_GRAPH_CLIENT_ID=<application (client) id>
NW_GRAPH_CLIENT_SECRET=<client secret value>
```

The agents get a token with the client-credentials flow (cached in memory until shortly before it
expires) and post to `/v1.0/users/{from}/sendMail` with `saveToSentItems`, so the report also lands
in the mailbox's Sent Items.

### Delegated (personal Outlook.com, or a tenant without admin rights)

1. In the [Microsoft Entra admin center](https://entra.microsoft.com), signed in with an account
   that may register apps in some directory, open **App registrations**, **New registration**.
   For Outlook.com pick **Personal Microsoft accounts only** (or **Accounts in any organizational
   directory and personal Microsoft accounts**), leave the redirect URI empty and register.
2. Copy the **Application (client) ID** into `NW_GRAPH_CLIENT_ID`.
3. Under **Authentication**, set **Allow public client flows** to **Yes** and save. The device-code
   sign-in needs it; no client secret is used.
4. Under **API permissions**, add **Microsoft Graph**, **Delegated permissions**, **Mail.Send** and
   **offline_access**.
5. Set `NW_GRAPH_MODE=delegated`, `NW_GRAPH_CLIENT_ID` and `NW_REPORT_EMAIL_TO`.
   `NW_GRAPH_TENANT_ID` defaults to `consumers` (personal accounts); for a work account use
   `organizations` or your tenant's ID. The report is sent as the signed-in person, so
   `NW_REPORT_EMAIL_FROM` is not used.
6. Sign in once:

   ```bash
   npm run graph-login
   # in Docker (the token goes to the agents-only graph-auth volume):
   docker compose exec agents node agents/dist/report/graph-login.js
   ```

   It prints Microsoft's message: open the page it names (https://microsoft.com/devicelogin), enter
   the code, sign in and accept. The refresh token is saved to `NW_GRAPH_TOKEN_FILE` (default
   `~/.night-watch/graph-token.json`, mode 0600); a path inside the repository is refused.

The agents then refresh an access token from it, save the rotated refresh token Microsoft sends back
(atomically, 0600) and post to `/v1.0/me/sendMail`. If the sign-in expires or is revoked, the log
says `email failed: ... run npm run graph-login again`.

### Sending and resending

Both calls have a 15-second time limit and one retry on 429 or 5xx that honours `Retry-After`. A
401 or 403 names what to check (the Mail.Send permission, admin consent, an access policy, the
mailbox). Errors carry only HTTP status and Microsoft's error codes, never the response body.

To (re)deliver an earlier night to every configured channel:

```bash
npm run report -- --night YYYY-MM-DD            # channels that already have it are skipped
npm run report -- --night YYYY-MM-DD --resend   # sends again, even to channels that have it
docker compose exec agents node agents/dist/report/cli.js --night YYYY-MM-DD --resend
```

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
# On the cloud server (real sshd moved to Tailscale first), agents on the host with the Fixer:
NW_ENV_FILE=/etc/night-watch/server.env npm run server-night
# or everything, agents included, in Docker:
docker compose -f docker-compose.yml -f docker-compose.server.yml up -d
```

See [Running on a public server](#running-on-a-public-server) for the server setup and the check
that the decoy sees real client addresses.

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
variables; when `tirion vortex status` fails, fixes are skipped and recorded, unless
`NW_FIXER_REQUIRE_VORTEX=false`, as in our runs), `gh` signed in with
rights to push branches and open pull requests, and a git remote (`NW_GIT_REMOTE`, default
`origin`). It starts the demo shop and the trap in Docker and runs the agents on the host with the
Fixer on. Tirion can read and write anything your user can, so keep the env file outside the
repository.

**What it opens:** when an attack hits one of the shop's weak spots, the Fixer runs Tirion headless
in a git worktree `../night-watch-fixes/<db-id>-<incident>` on branch
`fix/nw-<db-id>-incident-<incident>`. The Judge runs a Prettier check on the files the fix changed,
then lint, typecheck, tests and build on a clean
checkout of the fix (lint, typecheck and build for the whole repository; the tests only for the fix
scope, `npx vitest run demo-shop` without coverage and with `NW_JUDGE_TEST_TIMEOUT_MS`, default
60000, per test and hook, so they pass on a small, busy server), replays the attack (it must now be refused) and a recorded student rush (it
must still succeed), then pushes the branch and opens one pull request per incident. It then waits
for the pull request's `SonarQube quality gate` check (`NW_SONAR_CHECK`); a failed gate fails the
fix. When that check fails at a step before the scan (such as `npm test`), the fix is recorded as
"CI checks failed before the SonarQube scan: <step>" instead, in the log, the report and the
dashboard. The full suite still runs in CI on the pull request, and the Judge already waits for the
"SonarQube quality gate" check, whose CI job runs the full `npm test` first, so a fix that breaks
anything else still never passes. When the tests fail, the failure keeps Vitest's failed test names
and summary. Nothing is ever merged automatically. Tirion runs are capped (`NW_FIXER_MAX_RUNS` per night,
`NW_FIXER_RETRIES` per incident) and each one has a timeout.

## Running on a public server

The demo shop can face the real internet as a clearly labelled **test copy of QuillPrint** (our
zero-touch printing service for college students), for example at `https://shop.gowshik.in`. It is
new code with fake products, prices and orders: no QuillPrint code, data, keys or logo, and the real
QuillPrint is not hosted there. Every page shows a "Test copy" badge next to the name and a footer
saying it is a test copy run by Night Watch: there is no payment form, sign-up needs no email
address, and checkout ends in a "test order placed" page.

```bash
NW_ENV_FILE=/etc/night-watch/server.env npm run server-night
```

`scripts/server-night.sh` reads its settings only from `NW_ENV_FILE`, which must be outside the
repository. It starts the demo shop, the trap, Caddy and the decoy SSH server with
`docker-compose.yml`, `docker-compose.server.yml` and `docker-compose.night.yml` (in that order),
then runs the agents on the host with the Fixer on, like `npm run night`, reading the decoy's log
from `runs/night/ssh-trap-logs`.

**The server:**

- **Real SSH only over Tailscale.** Bind `sshd` to the Tailscale interface (or firewall port 22 so
  only the tailnet reaches it) and use key logins only. Port 22 on the public address goes to the
  decoy SSH server, so it must be free before the stack starts. If the real sshd listens on the
  Tailscale address port 22, `0.0.0.0:22` clashes with it ("address already in use"): set
  `NW_SSH_PUBLIC_BIND` to the server's own private network address, e.g. the address of its main
  interface; the cloud provider forwards the public IP to it with the client address kept. It
  defaults to `0.0.0.0`, and `server-night` prints the bind it uses.
- **Firewall:** allow 22 (the decoy), 80 and 443 (TCP, and UDP 443 for HTTP/3). Everything else the
  stack publishes (the shop on 8080, the limits API on 3100, the decoy's control API on 3200, the
  dashboard on 3003) is on 127.0.0.1 only. Look at the dashboard through an SSH tunnel over
  Tailscale.
- **DNS:** one `A` record for `NW_PUBLIC_HOST` pointing at the server, set to **DNS only** (no CDN
  proxy), so Caddy can get its certificate and sees real client addresses.
- **Settings** in the env file (see [.env.example](.env.example)): `NW_PUBLIC_HOST`, a random
  `NW_PUBLIC_ID_SALT` (`openssl rand -hex 32`) and a usable `NW_INTERNAL_TOKEN`.

**What runs where:** `docker-compose.server.yml` adds a `caddy` service (the official `caddy:2`
image, pinned) with automatic HTTPS, the HTTP to HTTPS redirect, HSTS, security headers, gzip, a
6 MB request limit and JSON access logs in the `caddy-logs` volume. Caddy proxies only to the public
shop (`demo-shop-public:3000`); the limits API is never proxied and still needs its token. The same
file publishes the decoy SSH server on `0.0.0.0:22` (or `NW_SSH_PUBLIC_BIND:22`) with the full
default allowlist (Tailscale, loopback and the private ranges). Caddy and the decoy are the only services published on
`0.0.0.0`; the base `docker-compose.yml` stays 127.0.0.1-only.

**Public mode** (`NW_PUBLIC_MODE=true`): the shop trusts no client header from the internet.
`X-Visitor-Id` and `X-Address-Group` are ignored (Caddy also strips them), and only Caddy, on its
fixed address `172.30.80.10` in the `shop` network, may set `X-Forwarded-For`; the shop takes its
rightmost hop that is not a trusted proxy as the client address, otherwise the connection's address.
Each internet visitor gets a pseudonymous address `ip-<hash>` and visitor ID `pv-<hash>` (from the
address and the user agent class), keyed with `NW_PUBLIC_ID_SALT`, so real addresses never reach
the request log, the agents or the reports. Caddy's own access log does keep addresses. Docker must
keep the client address on published ports (its default iptables mode); if the Caddy log shows only
Docker gateway addresses, fix that before going live.

**The decoy SSH server needs real client addresses too.** After deploying, connect to port 22 from
a machine outside the server and check that the decoy's log shows that machine's public address
(`tail runs/night/ssh-trap-logs/*.jsonl`, or the `ssh-trap-logs` volume when the agents run in
Docker). This matters more than for Caddy: if Docker hands the decoy its gateway's private address
instead (its userland proxy does this, for example for IPv6 connections), the private ranges on
the allowlist would silently ignore every attacker. In public mode the decoy says so at start-up
(`docker compose logs ssh-trap` names Docker's gateway), and every connection from a private or
gateway address gets a `WARNING` line there and in the night-shift log, at most once per address per
hour. Drills run on the server itself arrive from such addresses, so a warning right after a drill
is expected; any other one means internet attackers are not being counted.

**Real traffic and drills:** requests that arrive through Caddy are real visitors (people, search
engines and the internet's constant background of scanners). Drills are the traffic generator run
_on the server_ against `http://127.0.0.1:8080`: only requests from loopback or private addresses
keep their drill headers, so the generator can still act as many visitors, while nobody on the
internet can pose as one. The traffic truth file lists only drills, so the morning report scores
drills and reports real traffic as it was seen.

**Stopping everything:** Ctrl-C stops the agents. Then:

```bash
docker compose -f docker-compose.yml -f docker-compose.server.yml -f docker-compose.night.yml down
```

The `shop` network gets a fixed subnet in this mode, so after running the plain `docker compose up`
on the same machine, run `docker compose down` first.

## How Tirion and SonarQube were used

- **Tirion wrote the code.** The project was built with Tirion as the main coding tool, phase by
  phase, from the plans in [docs/](docs/README.md).
- **The Fixer runs Tirion headless** (`tirion --prompt ... --format result-json
--prompt-permission-mode fail-on-ask --timeout ...`) through Omega's command subagent runner, so
  an unattended run never waits for a person.
- **Vortex is supported, but was off in our runs.** Vortex is Tirion's own SonarQube connection. It was
  not available on our free SonarQube Cloud plan, so the fixes in this repository were checked by the
  quality gate in CI instead.
- **CI waits for the quality gate.** The `SonarQube quality gate` job in
  [.github/workflows/ci.yml](.github/workflows/ci.yml) runs on every push to `main` and every pull request, scans
  with `-Dsonar.qualitygate.wait=true` and fails when SonarQube Cloud's gate fails. The Judge reads
  that check on its own pull requests. Without `SONAR_TOKEN` the job is skipped and the Judge
  records the gate as "not configured", never as passed.
- **GitHub enforces it.** Since 23 December 2026, a rule on `main` refuses any change until the
  `SonarQube quality gate` and the build and test checks have passed.
- Commits where SonarQube issues were found and fixed: [reliability](https://github.com/Gowshik-S/night-watch/commit/28aa87d),
  [slow regular expressions](https://github.com/Gowshik-S/night-watch/commit/ed9e9c7) and [security](https://github.com/Gowshik-S/night-watch/commit/7f0f4a3).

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
  exceptions are in `docker-compose.server.yml`, for the public server: Caddy's 80 and 443, and the
  decoy SSH server's port 22. The decoy's control API is never published to the internet (internal
  network, or 127.0.0.1 for the host agents), and SSH drills only go to loopback or private targets.
- **The SSH decoy runs nothing.** Every command an intruder types is answered by a pure function
  over an in-memory filesystem; passwords are logged only as a length and a salted hash, and
  usernames and commands reach the models only as short, escaped, untrusted data.

## Results

**Over six unattended hours on a public server** (22 Dec 2026, untouched from 04:49 to 10:49 IST,
[run record](runs/official-2026-12-22/README.md),
[morning report](runs/official-2026-12-22/morning-report.png)). The full run of about 6 h 45 min had 63 incidents (57 of them in the
untouched six hours), 56 limits applied with 0 failures, all 4 simulated student rushes let through, 0 crashes. 59 of the 63 incidents were our own planned drills; 16
real visitors also reached the site. Tirion opened 3 pull requests; CI stopped all three, and nothing merged.

**The full fix path** ([pull request #4](https://github.com/Gowshik-S/night-watch/pull/4), after the run):
Tirion's fix passed all 9 Judge checks and the SonarQube quality gate, and was merged on 23 December on the author's
go-ahead. The demo shop now locks a login for up to a minute after 5 wrong passwords.

**Three days of real production traffic, replayed** ([method and totals](runs/quillprint-replay-2026-12-22/README.md)):
the detection rules read 23,958 requests from the log of [QuillPrint](https://quillprint.in), the author's own startup. They flagged 60
scanners looking for secret files or admin pages, 37 of them between 10 PM and 6 AM, and raised 1 false alarm. This
was a replay: nothing was blocked on QuillPrint.

## Honesty notes

- **The attacks are planned drills** generated by our own traffic script (`traffic/`) against our
  own demo shop. No real site was attacked. On the public server, real visitors can also reach the
  shop; they are told it is a test copy of QuillPrint, and the logs keep only pseudonymous IDs for them.
  There the SSH decoy also sees real internet bots; the morning report masks their addresses.
- **The data is fake.** All addresses come from the documentation ranges (192.0.2.0/24,
  198.51.100.0/24, 203.0.113.0/24) and the shop's data is generated in memory.
- **The demo shop's weak spots are intentional**: no per-visitor limit on sign-ups and no per-visitor
  upload quota. A third, no failed-login lockout, was fixed by Tirion in pull request #4. They are real
  gaps in how the shop was first written, left in on purpose so the Fixer has something honest to fix. See
  [the list of weak spots](docs/06-phase-fixer-judge.md#known-weak-spots-in-the-demo-shop-intentional-for-the-fixer).
- **Not tested live by the test suite:** Discord delivery and the Fixer's push and pull request
  are tested against stand-ins, not the real services. The quality gate result on a real pull
  request depends on the repository's SonarQube Cloud setup (`SONAR_TOKEN`, `SONAR_ORGANIZATION`,
  `SONAR_PROJECT_KEY`).

## Tools used

- Tirion (main tool): wrote the code, and runs headless as the Fixer agent's worker.
- Omega (`@future-agi/*`): runs the agent team, the hand-offs and the crash-safe checkpoints.
- SonarQube Cloud: checks every push to `main` and every pull request; its quality gate must pass on `main`.
- Claude (Claude Code): planning, prompts for Tirion, reviews and test runs, setting up and deploying the
  server, running the drills, the run notes, the QuillPrint log replay and editing the video. The Analyst,
  Commander and Reporter also run on a Claude model (Sonnet), and Tirion used Claude models (Opus).
- ElevenLabs: the demo video's voiceover, using a clone of the author's own voice.

## Known limits

- One machine, one database: SQLite with a single writing process (see
  [docs/data-model.md](docs/data-model.md)).
- Outside public mode, the demo shop trusts the `X-Visitor-Id` and `X-Address-Group` headers so
  the traffic script can act as many visitors. A real app must use the real connection address, as
  public mode does (see [Running on a public server](#running-on-a-public-server)).
- Limits live in the demo shop's memory; after a shop restart the Responder applies them again.
- The Fixer only works on the three known weak spots and does not know yet that the login one is fixed, so a
  password attack can still ask Tirion for that fix. It also needs `tirion` and `gh` on the host, and does
  not run inside Docker.
- Email delivery needs a Microsoft Graph app registration (Microsoft 365 or Outlook.com); there is
  no plain SMTP option.
- The Key Keeper (key rotation, phase 10) is a stretch goal and is not built.

## Commands

| Command                                  | What it does                                                     |
| ---------------------------------------- | ---------------------------------------------------------------- |
| `docker compose up`                      | Builds and runs the shop, trap, ssh-trap, agents and dashboard   |
| `npm run night`                          | Shop and trap in Docker, agents on the host with the Fixer on    |
| `npm run server-night`                   | Like `night`, on a public server with Caddy and the SSH decoy    |
| `npm run demo:pull-the-plug`             | The crash test: kill the agents mid-incident, then resume        |
| `npm run report -- [--night YYYY-MM-DD]` | Writes and delivers the morning report (`--resend` sends again)  |
| `npm run report-page -- <in> <out>`      | A printable HTML page from `summary.json`, optional notes last   |
| `npm run graph-login`                    | One-time Microsoft sign-in for emailing the report (delegated)   |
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
| `demo-shop/` | A QuillPrint test copy (fake data) the agents guard    |
| `caddy/`     | The Caddyfile for the public server                    |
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
