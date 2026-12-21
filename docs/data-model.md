# Data model: keeping records in order and correct

SQLite is enough for Night Watch, as long as the rules below are followed. It is a full ACID database: every change happens completely or not at all, even if the program crashes or the power goes off.

## Why SQLite fits

- **One writer.** Only the Night Watch agents process writes to the database. The demo shop writes its own log files, not to SQLite. SQLite is at its best with one writing process.
- **Small volume.** A night produces hundreds or thousands of incidents and actions, which is tiny for SQLite.
- **Nothing to run.** It's one file, so there's no database server to keep alive overnight.

## Where the data lives

| Data | Where | Why |
|---|---|---|
| Raw request logs (can be millions of lines) | JSON lines files from the demo shop | Too many to store row by row, and not needed after counting |
| Counts per time window, incidents, decisions, actions, fixes, decoy keys | SQLite | Small, structured, needs to be correct |
| Which workflow step an incident has reached | Omega's checkpoint store | Omega owns this for crash recovery |

Each piece of data has exactly **one** home. Omega knows where a workflow is; SQLite knows what has happened in the world. After a restart, each step checks SQLite before acting.

## Rules for order

1. **Order by a sequence number, not by time.** Every table has an `id INTEGER PRIMARY KEY` that SQLite increases on each insert. Clocks can jump or repeat; sequence numbers don't. Time is stored too, for the report.
2. **Append, never rewrite history.** The `events` table only gets new rows. To change something, add a new event (such as "limit expired") instead of editing an old one. The full story of the night can always be replayed in order.
3. **Remember the reading position.** Sentinel saves how far it has read in each log file (a byte offset). It saves that position **in the same transaction** as the incident it creates. After a crash, it continues from exactly the right line, with no line read twice and none skipped.

## Rules for correctness

1. **Transactions around every check-and-act.** "Is this action already done? If not, record it" happens inside one `BEGIN IMMEDIATE` transaction, so nothing can slip in between the check and the write.
2. **Let the database enforce "never twice".** `action_id` has a `UNIQUE` constraint and inserts use `ON CONFLICT DO NOTHING`. Even buggy code can't record the same action twice.
3. **Turn on the safety settings at startup:**

| Setting | Why |
|---|---|
| `PRAGMA journal_mode = WAL` | Readers don't block the writer, and crashes are handled cleanly |
| `PRAGMA synchronous = FULL` | Every finished transaction survives a power cut |
| `PRAGMA foreign_keys = ON` | Off by default in SQLite. Stops actions that point at missing incidents |
| `PRAGMA busy_timeout = 5000` | Waits briefly instead of failing if the file is busy |

4. **Strict tables.** Create tables with `STRICT`, so a wrong type (text in a number column) is rejected instead of stored silently.
5. **Record the outside world's state carefully.** For anything that affects another system (a limit in the demo shop, a branch, a pull request), first record "starting" in SQLite, then act, then record "done". On restart and on every tick, a "starting" row without "done" is checked against the real system before retrying. A network error, a timeout or a 5xx leaves the row "starting"; only a definite 4xx marks it failed.

## Tables

| Table | Holds | Key rule |
|---|---|---|
| `log_cursor` | File name and byte offset Sentinel has read up to | Updated in the same transaction as new incidents |
| `traffic_windows` | Counts per visitor and address per time window | Built from the logs, never edited; rows older than `sentinel.windowRetentionMs` (6 hours by default) are deleted, with a `windows_pruned` event |
| `incidents` | One row per incident: signals, status | `id` gives the order |
| `decisions` | Analyst verdict and Commander action, with evidence | Points to its incident (foreign key) |
| `actions` | Every action Responder takes, with expiry: shop limits, and `ssh_block` and `ssh_lockdown` at the decoy SSH server (migration 12 rebuilt `decisions` and `actions` for them, with foreign keys checked before commit) | `action_id` is `UNIQUE` |
| `fixes` | Branch, Tirion result, Judge checks, pull request link (migration 6) | One fix and one branch per incident (`UNIQUE`) |
| `fix_steps` | Every Fixer and Judge external effect: worktree, Tirion run, Judge, commit, push, pull request, quality gate (migration 6) | Recorded `starting`, then `done` or `failed`; `(fix_id, step_key)` is `UNIQUE` |
| `workflow_checkpoints`, `workflow_leases` | Latest checkpoint and owner of each incident's workflow (migration 4) | One row per incident |
| `fix_workflow_checkpoints`, `fix_workflow_leases` | The same for each incident's fix workflow (migration 7) | One row per incident |
| `decoy_keys` | Current and retired fake keys | Only one active at a time |
| `trap_requests` | What trapped visitors sent the trap app, copied from `trap.jsonl`, with credentials redacted (by the trap and again on copy: credential headers, password-like query, form and JSON fields, decoy keys kept only as their key ID) | Never edited; its byte offset is saved in `log_cursor` in the same transaction; rows older than `NW_TRAP_RETENTION_HOURS` (24 by default) are deleted, with a `trap_requests_pruned` event (migration 9 dropped the no-delete trigger) |
| `report_deliveries` | Each morning report delivery per night and channel (migration 8) | Recorded `starting`, then `sent` or `failed`; `(night_id, channel)` is `UNIQUE` |
| `ssh_observations` | What the decoy SSH server saw per address: failed and successful logins (username, password hash only), commands (sanitised), sessions without a login attempt (migration 12) | Never edited; copied in the same transaction as the `ssh` cursor and the incidents; rows older than `ssh.retentionMs` (24 hours) are deleted, with an `ssh_observations_pruned` event |
| `instance` | This database's random id, used in fix branch, worktree and Tirion session names (migration 11) | One row, created once, never changed |
| `events` | Append-only history of everything above | Never updated or deleted |

## Running it in Docker

- Keep the SQLite file on a local Docker volume, never on a network drive.
- Only the agents container mounts it for writing.
- Keep the file out of Git.
- After each night, copy it safely with `VACUUM INTO 'runs/<night>/night-watch.db'` so the night can be inspected later without stopping anything.
- `events` are never deleted during a night: they are the night's full story. They are archived with that `VACUUM INTO` copy; start the next night from a fresh file rather than deleting rows. Only `traffic_windows` is pruned while running, since the sliding window needs just the last few minutes.

## When SQLite would stop being enough

- Several machines or many processes writing at the same time
- Agents spread across servers
- Many teams sharing one Night Watch

None of these apply to this project. If they ever did, PostgreSQL would be the next step, and the same tables and rules would carry over.
