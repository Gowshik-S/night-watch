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

type JournalOpener = (path: string) => Promise<OmegaDurableTaskJournalStore & { close(): void }>;

/**
 * Omega's SQLite durable tool journal, opened on first use (the store opens asynchronously, the
 * app is built synchronously). One store serves every incident; each incident run has its own
 * journal run id. A failed open (a full disk, a locked file) fails that step and is tried again on
 * the next one, never kept for the life of the process.
 */
export function lazyJournalStore(
  path: string,
  openStore: JournalOpener = (at) => SqliteOmegaDurableTaskJournalStore.open(at),
): ClosableJournalStore {
  let opened: ReturnType<JournalOpener> | undefined;
  const open = (): ReturnType<JournalOpener> => {
    if (opened !== undefined) return opened;
    const attempt = openStore(path);
    opened = attempt;
    attempt.catch(() => {
      if (opened === attempt) opened = undefined;
    });
    return attempt;
  };
  return {
    save: async (input) => (await open()).save(input),
    get: async (key) => (await open()).get(key),
    list: async (filter) => (await open()).list(filter),
    close: async () => {
      const store = opened;
      opened = undefined;
      if (store !== undefined) (await store.catch(() => undefined))?.close();
    },
  };
}
