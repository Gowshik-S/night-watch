import type { Migration } from "./migrations.js";

/**
 * Trap request retention: what trapped visitors sent is only kept for the night's report, so rows
 * older than `NW_TRAP_RETENTION_HOURS` may be deleted. The no-delete trigger goes; deletes are made
 * only by the retention code (`pruneTrapRequests`), each recorded as a `trap_requests_pruned` event.
 * Rows still can't be edited, and `events` stays append-only.
 */
export const MIGRATION_009_TRAP_RETENTION: Migration = {
  version: 9,
  name: "trap request retention",
  sql: `
DROP TRIGGER trap_requests_no_delete;
CREATE INDEX trap_requests_created ON trap_requests (created_at);
`,
};
