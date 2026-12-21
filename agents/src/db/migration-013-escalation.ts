import type { Migration } from "./migrations.js";

const ACTIONS = "'watch', 'slow_down', 'trap', 'request_fix', 'escalate', 'block'";
const ATTACKS = "'flood', 'scan', 'password_guessing', 'intrusion', 'other'";

/**
 * Clear-cut floods and growing incidents:
 * - `decisions.analysis_source` may be `model+rules_floor`: the model's verdict with its confidence
 *   raised to the rules' on a clear-cut measured pattern (analyst/floor.ts). SQLite can't change a
 *   CHECK, so the table is rebuilt with every row (same ids), as in migration 12. `actions` and
 *   `fixes` reference it, so this runs with foreign keys off and is checked before it commits.
 * - `incidents.decided_snapshot`: the triggers and signals the latest decision saw (JSON, NULL
 *   before the first decision), so a material escalation since then can be told.
 * - `incidents.escalation_decided_ms`: log time of the latest decision made while the incident had
 *   escalated; early re-decisions wait `escalationCooldownMs` after it.
 */
const SQL = `
CREATE TABLE decisions_v13 (
  id INTEGER PRIMARY KEY,
  incident_id INTEGER NOT NULL REFERENCES incidents (id),
  decision_key TEXT NOT NULL UNIQUE,
  incident_revision INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('attack', 'real_rush', 'unclear')),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  attack_type TEXT CHECK (attack_type IN (${ATTACKS})),
  analysis_evidence TEXT NOT NULL CHECK (length(analysis_evidence) > 0),
  analysis_source TEXT NOT NULL CHECK (analysis_source IN ('model', 'rules', 'model+rules_floor')),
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
INSERT INTO decisions_v13 (id, incident_id, decision_key, incident_revision, verdict, confidence,
  attack_type, analysis_evidence, analysis_source, proposed_action, proposed_duration_seconds,
  proposal_reason, proposal_source, final_action, final_duration_seconds, policy_rules, reason, notes,
  created_at, targets)
SELECT id, incident_id, decision_key, incident_revision, verdict, confidence, attack_type,
  analysis_evidence, analysis_source, proposed_action, proposed_duration_seconds, proposal_reason,
  proposal_source, final_action, final_duration_seconds, policy_rules, reason, notes, created_at,
  targets FROM decisions ORDER BY id;
DROP TABLE decisions;
ALTER TABLE decisions_v13 RENAME TO decisions;
CREATE INDEX decisions_incident ON decisions (incident_id);

ALTER TABLE incidents ADD COLUMN decided_snapshot TEXT
  CHECK (decided_snapshot IS NULL OR json_valid(decided_snapshot));
ALTER TABLE incidents ADD COLUMN escalation_decided_ms INTEGER;
`;

export const MIGRATION_013_ESCALATION: Migration = {
  version: 13,
  name: "rules floor analysis source, decided snapshot for escalations",
  sql: SQL,
  rebuildsTables: true,
};
