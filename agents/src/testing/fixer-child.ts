/**
 * A Night Watch Fixer as a real child process, for the "never two Tirion runs at once" crash test:
 * `node <ts flags> fixer-child.ts <spec.json>` runs every unfinished fix with the fake Tirion in
 * `slow` mode, so the test can kill this process with SIGKILL while Tirion is still running.
 * The spec file and every path in it must stay inside the system temp folder, where the tests
 * keep their databases and fixtures, so the parent must pass its own TMPDIR (when set) through.
 */
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { openDatabase } from "../db/database.js";
import { FixerService } from "../fixer/service.js";
import { lazyJournalStore } from "../workflow/journal.js";
import { containedPath, parseChildSpec } from "./child-spec.js";
import { fixerHarness } from "./fixer-support.js";

const root = tmpdir();
const specPath = containedPath(root, process.argv[2] ?? "");
const spec = parseChildSpec(root, readFileSync(specPath, "utf8"));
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
