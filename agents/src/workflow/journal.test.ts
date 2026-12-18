import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { journalPathFor, lazyJournalStore } from "./journal.js";

describe("lazyJournalStore", () => {
  it("tries a failed open again on the next step instead of keeping the failure", async () => {
    let attempts = 0;
    const journal = lazyJournalStore(":memory:", async (path) => {
      attempts += 1;
      if (attempts === 1) throw new Error("disk full");
      return SqliteOmegaDurableTaskJournalStore.open(path);
    });
    await expect(journal.get("missing")).rejects.toThrow("disk full");
    expect(await journal.get("missing")).toBeUndefined();
    expect(await journal.list({})).toEqual([]);
    expect(attempts).toBe(2);
    await journal.close();
  });

  it("opens once, and closes without opening", async () => {
    let attempts = 0;
    const journal = lazyJournalStore(":memory:", (path) => {
      attempts += 1;
      return SqliteOmegaDurableTaskJournalStore.open(path);
    });
    await journal.close();
    expect(attempts).toBe(0);
    await journal.get("a");
    await journal.get("b");
    expect(attempts).toBe(1);
    await journal.close();
  });

  it("lives beside the database unless overridden", () => {
    expect(journalPathFor("data/night-watch.db")).toBe("data/omega-tool-journal.db");
    expect(journalPathFor(":memory:")).toBe(":memory:");
    expect(journalPathFor("data/night-watch.db", "/tmp/j.db")).toBe("/tmp/j.db");
  });
});
