import type { Migration } from "./migrations.js";

/**
 * Phase 7 (morning report): one row per night and delivery channel, so a report is sent at most
 * once per channel even when the report runs again after a crash. `status` moves starting → sent or
 * failed (a failed delivery may be tried again); the history is in `events`.
 */
export const MIGRATION_008_REPORT: Migration = {
  version: 8,
  name: "morning report deliveries",
  sql: `
CREATE TABLE report_deliveries (
  id INTEGER PRIMARY KEY,
  night_id TEXT NOT NULL CHECK (length(night_id) = 10),
  channel TEXT NOT NULL CHECK (length(channel) > 0),
  status TEXT NOT NULL CHECK (status IN ('starting', 'sent', 'failed')),
  detail TEXT NOT NULL,
  report_sha256 TEXT NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (night_id, channel)
) STRICT;
`,
};
