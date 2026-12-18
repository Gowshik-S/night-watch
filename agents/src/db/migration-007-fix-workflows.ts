import type { Migration } from "./migrations.js";

/**
 * Phase 6 under phase 4's crash safety: the fix workflow keeps its latest checkpoint and its lease
 * in its own tables, with the same columns as `workflow_checkpoints` and `workflow_leases`. Both
 * are keyed by incident (one fix per incident), so a fix runs beside its incident's workflow.
 */
const SQL = `
CREATE TABLE fix_workflow_checkpoints (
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
CREATE INDEX fix_workflow_checkpoints_status ON fix_workflow_checkpoints (status);

CREATE TABLE fix_workflow_leases (
  incident_id INTEGER PRIMARY KEY REFERENCES incidents (id),
  owner TEXT NOT NULL,
  owner_host TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
`;

export const MIGRATION_007: Migration = {
  version: 7,
  name: "fix workflow checkpoints and leases",
  sql: SQL,
};
