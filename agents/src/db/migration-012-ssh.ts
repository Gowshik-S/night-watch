import type { Migration } from "./migrations.js";

const ACTIONS = "'watch', 'slow_down', 'trap', 'request_fix', 'escalate', 'block'";
const KINDS = `${ACTIONS}, 'ssh_block', 'ssh_lockdown'`;
const ATTACKS = "'flood', 'scan', 'password_guessing', 'intrusion', 'other'";

/**
 * The SSH watch (docs/12-phase-ssh-watch.md):
 * - decisions may choose `block` and the `intrusion` attack type, and actions may be the SSH limits
 *   `ssh_block` and `ssh_lockdown`. SQLite can't change a CHECK, so both tables are rebuilt with
 *   every row (same ids). `actions` and `fixes` reference `decisions`, so this migration runs with
 *   foreign keys off and is checked with `PRAGMA foreign_key_check` before it commits (SQLite's
 *   documented way to rebuild a table).
 * - `ssh_observations`: what the decoy SSH server saw, one row per relevant log line (failed and
 *   successful logins, commands, sessions without a login attempt), sanitised again on the way in.
 *   Sentinel judges addresses from it; the morning report counts it. Old rows are deleted after the
 *   window retention, with an `ssh_observations_pruned` event.
 */
const SQL = `
CREATE TABLE decisions_v12 (
  id INTEGER PRIMARY KEY,
  incident_id INTEGER NOT NULL REFERENCES incidents (id),
  decision_key TEXT NOT NULL UNIQUE,
  incident_revision INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('attack', 'real_rush', 'unclear')),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  attack_type TEXT CHECK (attack_type IN (${ATTACKS})),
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
  created_at TEXT NOT NULL,
  targets TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(targets))
) STRICT;
INSERT INTO decisions_v12 (id, incident_id, decision_key, incident_revision, verdict, confidence,
  attack_type, analysis_evidence, analysis_source, proposed_action, proposed_duration_seconds,
  proposal_reason, proposal_source, final_action, final_duration_seconds, policy_rules, reason, notes,
  created_at, targets)
SELECT id, incident_id, decision_key, incident_revision, verdict, confidence, attack_type,
  analysis_evidence, analysis_source, proposed_action, proposed_duration_seconds, proposal_reason,
  proposal_source, final_action, final_duration_seconds, policy_rules, reason, notes, created_at,
  targets FROM decisions ORDER BY id;
DROP TABLE decisions;
ALTER TABLE decisions_v12 RENAME TO decisions;
CREATE INDEX decisions_incident ON decisions (incident_id);

CREATE TABLE actions_v12 (
  id INTEGER PRIMARY KEY,
  action_id TEXT NOT NULL UNIQUE,
  decision_id INTEGER NOT NULL REFERENCES decisions (id),
  incident_id INTEGER NOT NULL REFERENCES incidents (id),
  kind TEXT NOT NULL CHECK (kind IN (${KINDS})),
  target TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('starting', 'done', 'failed', 'recorded', 'expired',
    'skipped', 'superseded')),
  expires_at_ms INTEGER,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
INSERT INTO actions_v12 (id, action_id, decision_id, incident_id, kind, target, status, expires_at_ms,
  error, created_at, updated_at)
SELECT id, action_id, decision_id, incident_id, kind, target, status, expires_at_ms, error,
  created_at, updated_at FROM actions ORDER BY id;
DROP TABLE actions;
ALTER TABLE actions_v12 RENAME TO actions;
CREATE INDEX actions_status ON actions (status);
CREATE INDEX actions_incident ON actions (incident_id);
CREATE INDEX actions_decision ON actions (decision_id);
CREATE INDEX actions_target ON actions (target, status);

CREATE TABLE ssh_observations (
  id INTEGER PRIMARY KEY,
  address TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('auth_failed', 'auth_success', 'command', 'no_auth_session')),
  username TEXT,
  detail TEXT,
  log_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX ssh_observations_address ON ssh_observations (address, log_ms);
CREATE INDEX ssh_observations_time ON ssh_observations (log_ms);
`;

export const MIGRATION_012_SSH: Migration = {
  version: 12,
  name: "ssh watch: block action, ssh limits and observations",
  sql: SQL,
  rebuildsTables: true,
};
