import type { Migration } from "./migrations.js";

/**
 * Phase 5 (the trap): decoy key uses are counted per window, the fake decoy keys are kept with only
 * one active at a time, and what trapped visitors sent the trap app is copied from trap.jsonl.
 */
const SQL = `
ALTER TABLE traffic_windows ADD COLUMN decoy_key_uses INTEGER NOT NULL DEFAULT 0;

CREATE TABLE decoy_keys (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE CHECK (key GLOB 'nwdecoy_*'),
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
CREATE UNIQUE INDEX decoy_keys_one_active ON decoy_keys (status) WHERE status = 'active';

CREATE TABLE trap_requests (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  visitor_id TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  user_agent TEXT,
  body_bytes INTEGER NOT NULL CHECK (body_bytes >= 0),
  body_preview TEXT NOT NULL,
  delay_ms INTEGER NOT NULL CHECK (delay_ms >= 0),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX trap_requests_visitor ON trap_requests (visitor_id, id);
CREATE TRIGGER trap_requests_no_update BEFORE UPDATE ON trap_requests
BEGIN SELECT RAISE(ABORT, 'trap_requests is append-only'); END;
CREATE TRIGGER trap_requests_no_delete BEFORE DELETE ON trap_requests
BEGIN SELECT RAISE(ABORT, 'trap_requests is append-only'); END;
`;

export const MIGRATION_003_TRAP: Migration = { version: 3, name: "decoys and trap", sql: SQL };
