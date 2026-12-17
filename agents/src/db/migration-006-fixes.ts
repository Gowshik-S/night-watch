import type { Migration } from "./migrations.js";

/** What a fix can be doing. `pr_open`, `rejected`, `failed` and `skipped` are final. */
export const FIX_STATUSES = [
  "queued",
  "running",
  "pr_open",
  "rejected",
  "failed",
  "skipped",
] as const;
export const FINAL_FIX_STATUSES = ["pr_open", "rejected", "failed", "skipped"] as const;

/** The external effects (and checks) the Fixer and Judge record as starting, done or failed. */
export const FIX_STEP_KINDS = [
  "worktree",
  "vortex",
  "tirion",
  "judge",
  "commit",
  "push",
  "pr",
  "quality_gate",
] as const;

const list = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(", ");

/**
 * Phase 6: the Fixer and Judge. `fixes` holds one row per incident (one branch per incident, both
 * UNIQUE). `fix_steps` records every external effect as `starting` before it happens and `done` or
 * `failed` after, so a restart checks the real world before redoing anything. History of both goes
 * to the append-only `events` table.
 */
export const MIGRATION_006: Migration = {
  version: 6,
  name: "fixer and judge",
  sql: `
CREATE TABLE fixes (
  id INTEGER PRIMARY KEY,
  incident_id INTEGER NOT NULL UNIQUE REFERENCES incidents (id),
  decision_id INTEGER NOT NULL REFERENCES decisions (id),
  weakness TEXT NOT NULL,
  endpoint TEXT,
  branch TEXT NOT NULL UNIQUE,
  worktree TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (${list(FIX_STATUSES)})),
  tirion_runs INTEGER NOT NULL DEFAULT 0 CHECK (tirion_runs >= 0),
  vortex TEXT,
  tirion_session TEXT,
  tirion_outcome TEXT,
  cost_usd REAL,
  commit_sha TEXT,
  pr_url TEXT,
  quality_gate TEXT,
  failure TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX fixes_status ON fixes (status);

CREATE TABLE fix_steps (
  id INTEGER PRIMARY KEY,
  fix_id INTEGER NOT NULL REFERENCES fixes (id),
  step_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (${list(FIX_STEP_KINDS)})),
  status TEXT NOT NULL CHECK (status IN ('starting', 'done', 'failed')),
  detail TEXT NOT NULL CHECK (json_valid(detail)),
  created_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (fix_id, step_key)
) STRICT;
CREATE INDEX fix_steps_kind_time ON fix_steps (kind, created_at_ms);
`,
};
