import type { Migration } from "./migrations.js";

/**
 * Review fix: decoy keys get a neutral prefix (`svck_live_`, see shared/src/decoys.ts), so the
 * `decoy_keys.key` check accepts it as well as the old `nwdecoy_` keys already stored. SQLite cannot
 * change a CHECK in place, so the table is rebuilt with every row and its one-active index.
 */
const SQL = `
CREATE TABLE decoy_keys_v10 (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE CHECK (
    (key GLOB 'svck_live_*' OR key GLOB 'nwdecoy_*') AND key NOT GLOB '*[^0-9a-z_]*'
  ),
  key_id TEXT NOT NULL,
  action_id TEXT NOT NULL UNIQUE,
  incident_id INTEGER REFERENCES incidents (id),
  status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
  push_status TEXT NOT NULL CHECK (push_status IN ('starting', 'done', 'failed')),
  error TEXT,
  created_at TEXT NOT NULL,
  retired_at TEXT,
  updated_at TEXT NOT NULL
) STRICT;
INSERT INTO decoy_keys_v10 (id, key, key_id, action_id, incident_id, status, push_status, error,
  created_at, retired_at, updated_at)
SELECT id, key, key_id, action_id, incident_id, status, push_status, error, created_at, retired_at,
  updated_at FROM decoy_keys ORDER BY id;
DROP TABLE decoy_keys;
ALTER TABLE decoy_keys_v10 RENAME TO decoy_keys;
CREATE UNIQUE INDEX decoy_keys_one_active ON decoy_keys (status) WHERE status = 'active';
`;

export const MIGRATION_010_DECOY_KEY_PREFIX: Migration = {
  version: 10,
  name: "neutral decoy key prefix",
  sql: SQL,
};
