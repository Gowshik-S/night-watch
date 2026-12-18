/**
 * A temporary SQLite database shaped like the agents' tables the dashboard reads (only the columns
 * it uses). Tests write with this connection and the API reads through its own read-only one.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE incidents (
  id INTEGER PRIMARY KEY, subject_kind TEXT NOT NULL, subject TEXT NOT NULL, address TEXT NOT NULL,
  first_seen_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL, signals TEXT NOT NULL
) STRICT;
CREATE TABLE decisions (
  id INTEGER PRIMARY KEY, incident_id INTEGER NOT NULL, confidence REAL NOT NULL,
  attack_type TEXT, analysis_evidence TEXT NOT NULL, proposed_action TEXT NOT NULL,
  final_duration_seconds INTEGER NOT NULL, reason TEXT NOT NULL, notes TEXT NOT NULL
) STRICT;
CREATE TABLE traffic_windows (
  id INTEGER PRIMARY KEY, window_start_ms INTEGER NOT NULL, window_ms INTEGER NOT NULL,
  subject_kind TEXT NOT NULL, subject TEXT NOT NULL, requests INTEGER NOT NULL,
  limited INTEGER NOT NULL
) STRICT;
CREATE TABLE events (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, incident_id INTEGER, action_id TEXT,
  data TEXT NOT NULL, created_at_ms INTEGER NOT NULL, created_at TEXT NOT NULL
) STRICT;
`;

export interface TempDb {
  readonly path: string;
  readonly db: DatabaseSync;
  insertEvent(
    type: string,
    data: Record<string, unknown>,
    atMs: number,
    incidentId?: number | null,
    actionId?: string | null,
  ): number;
  dispose(): void;
}

export function createTempDb(): TempDb {
  const dir = mkdtempSync(join(tmpdir(), "nw-dashboard-"));
  const path = join(dir, "night-watch.db");
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  return {
    path,
    db,
    insertEvent(type, data, atMs, incidentId = null, actionId = null) {
      const result = db
        .prepare(
          "INSERT INTO events (type, incident_id, action_id, data, created_at_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(type, incidentId, actionId, JSON.stringify(data), atMs, new Date(atMs).toISOString());
      return Number(result.lastInsertRowid);
    },
    dispose() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
