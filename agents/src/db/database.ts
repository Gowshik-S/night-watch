import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { MIGRATIONS, type Migration } from "./migrations.js";

export type Db = DatabaseSync;

/** The safety settings docs/data-model.md requires, applied on every open. */
export const PRAGMAS = [
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = FULL",
  "PRAGMA foreign_keys = ON",
  "PRAGMA busy_timeout = 5000",
] as const;

const versionRow = z.object({ version: z.number() });

/** Opens (creating if needed) the Night Watch database, applies the pragmas and migrates it. */
export function openDatabase(path: string, migrations: readonly Migration[] = MIGRATIONS): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    for (const pragma of PRAGMAS) db.exec(pragma);
    migrate(db, migrations);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Applies every migration newer than the database's version, each in its own transaction. */
export function migrate(db: Db, migrations: readonly Migration[] = MIGRATIONS): number[] {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT",
  );
  const current = versionRow.parse(
    db.prepare("SELECT coalesce(max(version), 0) AS version FROM schema_migrations").get(),
  ).version;
  const applied: number[] = [];
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (migration.version <= current) continue;
    const rebuild = migration.rebuildsTables === true;
    // SQLite's way to rebuild a referenced table: foreign keys off (only possible outside a
    // transaction), the rebuild in one transaction, a foreign_key_check before it commits.
    if (rebuild) db.exec("PRAGMA foreign_keys = OFF");
    try {
      inTransaction(db, () => {
        db.exec(migration.sql);
        if (rebuild && db.prepare("PRAGMA foreign_key_check").all().length > 0)
          throw new Error(`migration ${String(migration.version)} broke a foreign key`);
        db.prepare(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
        ).run(migration.version, migration.name, new Date().toISOString());
      });
    } finally {
      if (rebuild) db.exec("PRAGMA foreign_keys = ON");
    }
    applied.push(migration.version);
  }
  return applied;
}

let savepointCounter = 0;

/**
 * Runs `work` in one `BEGIN IMMEDIATE` transaction: everything commits or nothing does. Called inside
 * another transaction it uses a savepoint, so repository functions compose into bigger transactions.
 */
export function inTransaction<T>(db: Db, work: () => T): T {
  if (db.isTransaction) {
    savepointCounter += 1;
    const name = `nw_sp_${String(savepointCounter)}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = work();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    }
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Reads one pragma's value, for checks and tests. */
export function pragmaValue(db: Db, name: string): unknown {
  const row = db.prepare(`PRAGMA ${name}`).get();
  return row === undefined ? undefined : Object.values(row)[0];
}
