import { MIGRATION_005_TRAP } from "./migration-005-trap.js";
import { MIGRATION_006 } from "./migration-006-fixes.js";
import { MIGRATION_007 } from "./migration-007-fix-workflows.js";
import { MIGRATION_008_REPORT } from "./migration-008-report.js";
import { MIGRATION_009_TRAP_RETENTION } from "./migration-009-trap-retention.js";
import { MIGRATION_010_DECOY_KEY_PREFIX } from "./migration-010-decoy-key-prefix.js";
import { MIGRATION_011_INSTANCE } from "./migration-011-instance.js";
import { MIGRATION_012_SSH } from "./migration-012-ssh.js";
import { MIGRATION_013_ESCALATION } from "./migration-013-escalation.js";

/**
 * Schema migrations, versioned in code and applied in order at start-up (see docs/data-model.md).
 * Never edit a migration that has shipped: add a new one.
 */
export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  /**
   * Rebuilds tables other tables reference: runs with foreign keys off and must pass
   * `PRAGMA foreign_key_check` before it commits (see `migrate`).
   */
  readonly rebuildsTables?: boolean;
}

const OPEN_STATUSES = "'open', 'watching', 'acted', 'escalated', 'fix_requested'";
const ACTIONS = "'watch', 'slow_down', 'trap', 'request_fix', 'escalate'";

const appendOnly = (table: string): string => `
CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
`;

const V1 = `
CREATE TABLE log_cursor (
  id INTEGER PRIMARY KEY,
  file TEXT NOT NULL UNIQUE,
  inode INTEGER NOT NULL,
  byte_offset INTEGER NOT NULL CHECK (byte_offset >= 0),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE traffic_windows (
  id INTEGER PRIMARY KEY,
  window_start_ms INTEGER NOT NULL,
  window_ms INTEGER NOT NULL CHECK (window_ms > 0),
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('visitor', 'address')),
  subject TEXT NOT NULL,
  address TEXT NOT NULL,
  requests INTEGER NOT NULL CHECK (requests >= 0),
  limited INTEGER NOT NULL,
  errors INTEGER NOT NULL,
  login_attempts INTEGER NOT NULL,
  failed_logins INTEGER NOT NULL,
  decoy_hits INTEGER NOT NULL,
  browse INTEGER NOT NULL,
  account INTEGER NOT NULL,
  uploads INTEGER NOT NULL,
  orders INTEGER NOT NULL,
  other INTEGER NOT NULL,
  req_bytes INTEGER NOT NULL,
  res_bytes INTEGER NOT NULL,
  duration_ms REAL NOT NULL,
  max_duration_ms REAL NOT NULL,
  ua_browser INTEGER NOT NULL,
  ua_script INTEGER NOT NULL,
  ua_unknown INTEGER NOT NULL,
  path_counts TEXT NOT NULL CHECK (json_valid(path_counts)),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX traffic_windows_subject ON traffic_windows (subject_kind, subject, window_start_ms);
CREATE INDEX traffic_windows_address ON traffic_windows (subject_kind, address, window_start_ms);
${appendOnly("traffic_windows")}

CREATE TABLE incidents (
  id INTEGER PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('visitor', 'address')),
  subject TEXT NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (${OPEN_STATUSES}, 'closed')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  decided_revision INTEGER NOT NULL DEFAULT 0,
  triggers TEXT NOT NULL CHECK (json_valid(triggers)),
  signals TEXT NOT NULL CHECK (json_valid(signals)),
  visitor_ids TEXT NOT NULL CHECK (json_valid(visitor_ids)),
  evidence TEXT NOT NULL,
  first_seen_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL,
  last_decided_ms INTEGER,
  opened_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
) STRICT;
CREATE UNIQUE INDEX incidents_one_open_per_subject ON incidents (subject_kind, subject)
  WHERE status IN (${OPEN_STATUSES});
CREATE INDEX incidents_status ON incidents (status);

CREATE TABLE decisions (
  id INTEGER PRIMARY KEY,
  incident_id INTEGER NOT NULL REFERENCES incidents (id),
  decision_key TEXT NOT NULL UNIQUE,
  incident_revision INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('attack', 'real_rush', 'unclear')),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  attack_type TEXT CHECK (attack_type IN ('flood', 'scan', 'password_guessing', 'other')),
  analysis_evidence TEXT NOT NULL CHECK (length(analysis_evidence) > 0),
  analysis_source TEXT NOT NULL CHECK (analysis_source IN ('model', 'rules')),
  proposed_action TEXT NOT NULL CHECK (proposed_action IN (${ACTIONS})),
  proposed_duration_seconds INTEGER NOT NULL,
  proposal_reason TEXT NOT NULL,
  proposal_source TEXT NOT NULL CHECK (proposal_source IN ('model', 'rules')),
  final_action TEXT NOT NULL CHECK (final_action IN (${ACTIONS})),
  final_duration_seconds INTEGER NOT NULL CHECK (final_duration_seconds >= 0),
  policy_rules TEXT NOT NULL CHECK (json_valid(policy_rules)),
  reason TEXT NOT NULL CHECK (length(reason) > 0),
  notes TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX decisions_incident ON decisions (incident_id);

CREATE TABLE actions (
  id INTEGER PRIMARY KEY,
  action_id TEXT NOT NULL UNIQUE,
  decision_id INTEGER NOT NULL REFERENCES decisions (id),
  incident_id INTEGER NOT NULL REFERENCES incidents (id),
  kind TEXT NOT NULL CHECK (kind IN (${ACTIONS})),
  target TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('starting', 'done', 'failed', 'recorded', 'expired')),
  expires_at_ms INTEGER,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX actions_status ON actions (status);
CREATE INDEX actions_incident ON actions (incident_id);

CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  incident_id INTEGER REFERENCES incidents (id),
  action_id TEXT,
  data TEXT NOT NULL CHECK (json_valid(data)),
  created_at_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX events_type_time ON events (type, created_at_ms);
CREATE INDEX events_incident ON events (incident_id);
${appendOnly("events")}
`;

/**
 * The request log became never-renamed segments (`requests-<boot_id>-<n>.jsonl`), so the cursor is
 * now a segment name and byte offset. An old inode-based cursor can't point into the new files, so
 * the table is recreated empty. `log_boots` holds the highest `seq` counted per demo-shop boot, so
 * a line read twice (same boot_id and seq) is never counted twice.
 */
const V2 = `
DROP TABLE log_cursor;
CREATE TABLE log_cursor (
  id INTEGER PRIMARY KEY,
  file TEXT NOT NULL UNIQUE,
  segment TEXT NOT NULL,
  byte_offset INTEGER NOT NULL CHECK (byte_offset >= 0),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE log_boots (
  id INTEGER PRIMARY KEY,
  boot_id TEXT NOT NULL UNIQUE,
  max_seq INTEGER NOT NULL CHECK (max_seq >= 0),
  updated_at TEXT NOT NULL
) STRICT;
`;

/**
 * - `decisions.targets`: the visitors a decision applies to, fixed when it is made, so the Responder
 *   never recomputes them from the live incident.
 * - `incidents.visitor_profiles` (per-visitor numbers from the latest evidence, used to pick targets)
 *   and `incidents.new_visitors_revision` (the revision at which unseen visitor IDs last appeared).
 * - `actions` gains the `skipped` (a stronger or longer limit already covers the visitor) and
 *   `superseded` (a newer limit replaced it in the shop) statuses. SQLite can't change a CHECK, so
 *   the table is rebuilt; nothing references it.
 * - Old `traffic_windows` rows may now be deleted (retention). Rows are still never edited, and
 *   `events` stays append-only.
 */
const V3 = `
ALTER TABLE decisions ADD COLUMN targets TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(targets));
ALTER TABLE incidents ADD COLUMN visitor_profiles TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(visitor_profiles));
ALTER TABLE incidents ADD COLUMN new_visitors_revision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE actions_v3 (
  id INTEGER PRIMARY KEY,
  action_id TEXT NOT NULL UNIQUE,
  decision_id INTEGER NOT NULL REFERENCES decisions (id),
  incident_id INTEGER NOT NULL REFERENCES incidents (id),
  kind TEXT NOT NULL CHECK (kind IN (${ACTIONS})),
  target TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('starting', 'done', 'failed', 'recorded', 'expired',
    'skipped', 'superseded')),
  expires_at_ms INTEGER,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
INSERT INTO actions_v3 (id, action_id, decision_id, incident_id, kind, target, status, expires_at_ms,
  error, created_at, updated_at)
  SELECT id, action_id, decision_id, incident_id, kind, target, status, expires_at_ms, error,
    created_at, updated_at FROM actions;
DROP TABLE actions;
ALTER TABLE actions_v3 RENAME TO actions;
CREATE INDEX actions_status ON actions (status);
CREATE INDEX actions_incident ON actions (incident_id);
CREATE INDEX actions_decision ON actions (decision_id);
CREATE INDEX actions_target ON actions (target, status);

DROP TRIGGER traffic_windows_no_delete;
CREATE INDEX traffic_windows_start ON traffic_windows (window_start_ms);
`;

/**
 * Crash safety (phase 4):
 * - `workflow_checkpoints`: the latest checkpoint of each incident's workflow, with the durable tool
 *   journal's run id, written in the awaited `workflow.checkpointed` handler. `status` says whether
 *   the workflow still has to be resumed after a restart.
 * - `workflow_leases`: which process owns an incident's workflow right now, with an expiry, so two
 *   processes never run or resume the same incident at once.
 */
const V4 = `
CREATE TABLE workflow_checkpoints (
  incident_id INTEGER PRIMARY KEY REFERENCES incidents (id),
  run_no INTEGER NOT NULL CHECK (run_no >= 1),
  journal_run_id TEXT NOT NULL,
  workflow_run_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'finished', 'failed', 'abandoned')),
  phase TEXT,
  superstep INTEGER,
  next_step TEXT,
  checkpoint TEXT CHECK (checkpoint IS NULL OR json_valid(checkpoint)),
  saved_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX workflow_checkpoints_status ON workflow_checkpoints (status);

CREATE TABLE workflow_leases (
  incident_id INTEGER PRIMARY KEY REFERENCES incidents (id),
  owner TEXT NOT NULL,
  owner_host TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "core tables", sql: V1 },
  { version: 2, name: "segment log cursor", sql: V2 },
  { version: 3, name: "decision targets, skipped actions, window retention", sql: V3 },
  { version: 4, name: "workflow checkpoints and leases", sql: V4 },
  MIGRATION_005_TRAP,
  // Phase 6 (Fixer and Judge), each in its own file.
  MIGRATION_006,
  MIGRATION_007,
  // Phase 7: morning report deliveries.
  MIGRATION_008_REPORT,
  MIGRATION_009_TRAP_RETENTION,
  // Review fix: a neutral decoy key prefix.
  MIGRATION_010_DECOY_KEY_PREFIX,
  // Phase 6 review: the per-database id in fix branch, worktree and session names.
  MIGRATION_011_INSTANCE,
  // The SSH watch.
  MIGRATION_012_SSH,
  // Clear-cut floods keep the rules' confidence; growing incidents are decided again.
  MIGRATION_013_ESCALATION,
];
