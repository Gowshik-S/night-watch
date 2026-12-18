import type { Migration } from "./migrations.js";

/**
 * Phase 6 review: one random id per database, created once. The Fixer puts it in every branch,
 * worktree and Tirion session name, so two databases (a test run, a fresh night) never pick up each
 * other's `fix/...-incident-1` branch or `nw-...-incident-1` session.
 */
export const MIGRATION_011_INSTANCE: Migration = {
  version: 11,
  name: "database instance id",
  sql: `
CREATE TABLE instance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  instance_id TEXT NOT NULL CHECK (length(instance_id) BETWEEN 6 AND 32),
  created_at TEXT NOT NULL
) STRICT;
`,
};
