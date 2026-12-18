/**
 * A Night Watch Fixer as a real child process, for the "never two Tirion runs at once" crash test:
 * `node <ts flags> fixer-child.ts <spec.json>` runs every unfinished fix with the fake Tirion in
 * `slow` mode, so the test can kill this process with SIGKILL while Tirion is still running.
 */
import { readFileSync } from "node:fs";
import { openDatabase } from "../db/database.js";
import { FixerService } from "../fixer/service.js";
import { lazyJournalStore } from "../workflow/journal.js";
import { fixerHarness, type GitFixture } from "./fixer-support.js";

interface ChildSpec {
  readonly dbPath: string;
  readonly journalPath: string;
  readonly fixture: GitFixture;
  readonly slowMs: number;
}

const spec = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as ChildSpec;
const db = openDatabase(spec.dbPath);
const journal = lazyJournalStore(spec.journalPath);
const harness = fixerHarness(db, spec.fixture, {
  mode: "slow",
  journal,
  tirionEnv: { TIRION_FAKE_SLOW_MS: String(spec.slowMs) },
});
await new FixerService(harness.deps).drain();
await journal.close();
db.close();
