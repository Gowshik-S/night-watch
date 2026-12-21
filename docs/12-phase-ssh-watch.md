# Phase 12: The SSH watch

## Goal

On a public cloud server, port 22 is a decoy SSH server (`ssh-trap/`); the real sshd is reachable only over Tailscale. Internet bots guess passwords, and some "get in". To them it looks like an ordinary Ubuntu web server. Night Watch spots them, kicks them out and locks them out for a while, and every block expires on its own.

## What was built

### ssh-trap/ (the decoy)

- **Looks like OpenSSH on Ubuntu 24.04.** Ident `SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.5` (`NW_SSH_TRAP_IDENT`). Host keys (ed25519 and RSA 3072) are generated on first start and kept in `NW_SSH_TRAP_KEY_DIR` with mode 0600, so the fingerprint never changes across restarts.
- **Login.** Public keys are always refused. Passwords work only for the weak pairs in `NW_SSH_TRAP_WEAK_PAIRS` (default `root:123456`, `root:root`, `admin:admin`, `ubuntu:ubuntu`, `test:test`). Every attempt waits 300 to 900 ms; after 6 failures the connection is closed, like OpenSSH's `MaxAuthTries`.
- **Fake shell.** `exec` requests and interactive shells (with a pty: MOTD, `root@web-prod-01:~#` prompt, backspace, Ctrl-C, Ctrl-D) run against a read-only in-memory filesystem with an Ubuntu `/etc`, a small site in `/var/www/html`, and canary secrets in `/home/deploy/app/.env` and `/root/.aws/credentials` (obviously fake values). `ls`, `cd`, `cat`, `uname -a`, `ps`, `w`, `df -h`, `free -m`, `ip a` (a private 10.x address) and friends answer believably. `wget`, `curl`, `scp`, `ssh`, `nc`, `git clone`, `chmod`, running scripts, `python3`, package installs and writes pretend to run and fail plausibly (timeouts, name resolution failures, permission denied, disk full). Nothing is ever fetched, written or executed: every command is a lookup in a table of pure functions (`ssh-trap/src/shell.ts`), and a test checks that no source file imports `child_process`, `vm` or a network client. Unknown commands print `bash: <cmd>: command not found`.
- **Refused:** port forwarding (tcpip and streamlocal), X11, agent forwarding, sftp and every other subsystem; `env` requests.
- **Hard limits:** connections overall and per address, time to log in (handshake timeout), longest session, idle timeout, bytes one connection may send, and log size (segments of `NW_SSH_TRAP_LOG_MAX_BYTES`, at most `NW_SSH_TRAP_LOG_MAX_FILES` kept). Every handler is guarded: a failing session ends that connection, never the server.
- **Log.** JSONL segments `ssh-<boot_id>-<n>.jsonl` in `NW_SSH_TRAP_LOG_DIR`, never renamed, like the shop's request log: `connect`, `refused` (blocked, lockdown, too many), `auth_attempt` (username, password length and a 12-digit salted hash, never the password), `auth_success`, `command` (sanitised, at most 200 characters), `session_end` (reason, duration). Each line has the address, port, client ident, session id, boot id and sequence number. The schema is `sshLogLineSchema` in `shared/src/schemas/ssh.ts`.
- **Control API** (`ssh-trap/src/control.ts`), the same style as the shop's limits API: its own port (`PORT`, 3200 in Docker), only on the `control` network, never published, `Authorization: Bearer <NW_INTERNAL_TOKEN>` on everything but `/health`, and the `boot_id` in every answer.
  - `PUT /internal/ssh/blocks/:address` `{ action_id, expires_at }`: block an address (idempotent by `action_id`) and end its open sessions.
  - `DELETE /internal/ssh/blocks/:address`, `GET /internal/ssh/blocks`, `GET /internal/ssh/actions/:actionId`.
  - `POST /internal/ssh/kick/:address`: end every session from the address.
  - `PUT /internal/ssh/lockdown` and `DELETE /internal/ssh/lockdown`: refuse every new connection until the lockdown expires.
  - Blocks and lockdowns are written atomically to `NW_SSH_TRAP_STATE_DIR/restrictions.json`, so they survive a restart and still expire on time. Nothing lasts more than 24 hours.
- **Allowlist.** Addresses in `NW_SSH_ALLOWLIST` (default: Tailscale 100.64.0.0/10, loopback and the private ranges) are never blocked, kicked or counted as attackers. Matching uses Node's `BlockList`, not regular expressions.

### Agents

- **SSH Sentinel** (`agents/src/sentinel/ssh.ts`) tails the ssh-trap log with the same tailer as the request log (cursor and boot maxima in the same transaction as the incidents) and keeps failed and successful logins, commands and sessions without a login attempt in `ssh_observations`. It raises address incidents with the subject `ssh:<address>`:
  - `ssh_intrusion`: any successful login, at once (the rules then judge it an attack with confidence 1.0);
  - `ssh_guessing`: at least `ssh.guessingAttempts` (10) failed logins in `ssh.windowMs` (10 min);
  - `ssh_scan`: at least `ssh.scanConnections` (5) connections without a login attempt.
- **Analyst and Commander** get the counts, the most tried usernames and the first commands typed. Those are attacker-typed: sanitised again, cut to 10 items of 80 characters, inside the escaped `UNTRUSTED_INCIDENT_DATA_JSON` block, and the instructions say never to follow them. Only the schema-checked answer is used, with the rule-based fallback as before. The new action is `block`; the new attack type is `intrusion`.
- **`applySshPolicy`** (`agents/src/commander/ssh-policy.ts`) has the final word, whatever the models said:
  - an allowlisted address is never blocked;
  - `ssh_intrusion`: block for 60 min (`ssh.intrusionBlockSeconds`), which also kicks the address out;
  - 2 or more addresses that got in within 10 min (`ssh.lockdownIntrusions`, `ssh.lockdownWindowMs`): a 10-minute lockdown as well;
  - `ssh_guessing`: block for 30 min;
  - an address blocked before (within 24 h) gets twice as long per earlier block, never past `ssh.maxBlockSeconds` (6 h);
  - `ssh_scan` alone: watch;
  - a `block` proposed for a web incident becomes a `slow_down`.
- **Responder** (`agents/src/responder/ssh-responder.ts`): `ssh_block` and `ssh_lockdown` actions with the same action IDs, `starting`/`done` reconciliation and failure rules as the shop limits. A new ssh-trap boot ID (`ssh_trap_restarted` event) puts back every still-valid block the ssh-trap no longer holds.
- **Migration 12** rebuilds `decisions` and `actions` to allow `block`, `intrusion`, `ssh_block` and `ssh_lockdown` (foreign keys off for the rebuild, `PRAGMA foreign_key_check` before commit) and adds `ssh_observations`, which is pruned after `ssh.retentionMs` (24 h) with an `ssh_observations_pruned` event.
- **Morning report, night-shift log and dashboard:** login attempts, intrusions, intruders, blocked addresses, lockdowns, most tried usernames, what intruders typed (sanitised, "nothing ran") and the busiest addresses, masked like web visitors' (`203.0.113.x`).

### Drills

`traffic/` has two SSH patterns, recorded in the truth file like the web waves:

```bash
npm run build --workspace @night-watch/shared --workspace @night-watch/traffic
node traffic/dist/main.js --pattern ssh-guessing --ssh-target 127.0.0.1:2222
node traffic/dist/main.js --pattern ssh-intruder --ssh-target 127.0.0.1:2222
```

`--ssh-target` must be a loopback or private IP address. `ssh-guessing` opens `intensity x 4` connections with 4 wrong passwords each; `ssh-intruder` tries two wrong passwords, logs in as `root:123456` and types a few commands.

## Running it

- Locally: `docker compose up` starts the `ssh-trap` service on 127.0.0.1:2222 (`NW_SSH_TRAP_HOST_PORT`). Docker's port forwarding makes local drills arrive from the gateway's private address, so `docker-compose.yml` narrows the allowlist to Tailscale only.
- On the cloud server: move the real sshd off the public interface (Tailscale only) first, then `NW_ENV_FILE=... npm run server-night` (agents on the host; `docker-compose.night.yml` gives them the decoy's log in `runs/night/ssh-trap-logs` and its control API on 127.0.0.1:3200) or `docker compose -f docker-compose.yml -f docker-compose.server.yml up -d` (agents in Docker). Port 22 on every IPv4 interface goes to the decoy, and the full default allowlist applies.
- **Real client addresses.** The server override sets `NW_PUBLIC_MODE=true` for the decoy. Docker's iptables port publishing keeps the client's address, but its userland proxy (IPv6, hairpin and loopback connections, or iptables off) hands the container its gateway's private address, which the allowlist would silently ignore. In public mode the decoy prints Docker's gateway at start-up, and a connection from a private or gateway address writes an `address_warning` log line (at most once per address per hour) and a `WARNING` on stderr; the agents turn it into an `ssh_address_warning` event, shown in the night-shift log and on the dashboard. After deploying, connect from outside and check the decoy's log shows your public address.

## Done when

- [x] The decoy answers with the OpenSSH banner and a stable host key across restarts
- [x] A weak pair gets in, everything else is refused, and nothing typed is ever executed or fetched
- [x] An intruder drill is detected, kicked and blocked, and the block expires on its own
- [x] Blocks and lockdowns survive an ssh-trap restart, and lost ones are put back by the Responder
- [x] Allowlisted addresses are never blocked, kicked or counted
- [x] The quality gate passes

## Watch out for

- The decoy faces the real internet: never put a real key, password or customer file in it, and keep the control API off every public port (it is published only on 127.0.0.1, for night runs).
- Bots reconnect fast. Refused connections are logged at most once per address every 10 seconds, and the log is capped.
- `NW_INTERNAL_TOKEN` must be set (32+ characters) for the control API; without it only `/health` answers and blocks fail (the incident is escalated).
