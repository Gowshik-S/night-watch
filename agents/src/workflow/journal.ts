import { dirname, join } from "node:path";
import {
  SqliteOmegaDurableTaskJournalStore,
  type OmegaDurableTaskJournalStore,
} from "@future-agi/omega-core";

export type ClosableJournalStore = OmegaDurableTaskJournalStore & { close(): Promise<void> };

/** Where the durable tool journal lives: beside the Night Watch database, in its own file. */
export function journalPathFor(dbPath: string, override?: string): string {
  if (override !== undefined) return override;
  return dbPath === ":memory:" ? ":memory:" : join(dirname(dbPath), "omega-tool-journal.db");
}

/**
 * Omega's SQLite durable tool journal, opened on first use (the store opens asynchronously, the
 * app is built synchronously). One store serves every incident; each incident run has its own
 * journal run id.
 */
export function lazyJournalStore(path: string): ClosableJournalStore {
  let opened: Promise<SqliteOmegaDurableTaskJournalStore> | undefined;
  const open = (): Promise<SqliteOmegaDurableTaskJournalStore> =>
    (opened ??= SqliteOmegaDurableTaskJournalStore.open(path));
  return {
    save: async (input) => (await open()).save(input),
    get: async (key) => (await open()).get(key),
    list: async (filter) => (await open()).list(filter),
    close: async () => {
      if (opened !== undefined) (await opened).close();
    },
  };
}
