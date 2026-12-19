import { isNightId, readNightRules, runIfMain } from "@night-watch/shared";
import { readAgentsConfig } from "../config/env.js";
import { openDatabase } from "../db/database.js";
import { nightId as nightIdFor } from "../lifecycle.js";
import { nightShiftTarget, syncNightShiftLog } from "./writer.js";

export interface CliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const USAGE = "usage: npm run night-log -- [--night <night-id>]";
/** A night id, or a run log folder name such as `pull-the-plug` (from NW_NIGHT_ID). */
const FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * `npm run night-log`: writes `runs/<night-id>/night-shift.log` again from the events table (the
 * run log's night by default: NW_NIGHT_ID, else the current night). Returns the exit code.
 */
export function nightLogCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  io: CliIo,
  now: () => number = Date.now,
): number {
  const agents = readAgentsConfig(env);
  const rules = readNightRules(env);
  let folder = agents.nightId ?? nightIdFor(now(), rules);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--night") {
      folder = args[(i += 1)] ?? "";
    } else {
      io.err(USAGE);
      return 2;
    }
  }
  if (!FOLDER.test(folder) || (/^\d{4}-/.test(folder) && !isNightId(folder))) {
    io.err(`not a night id: ${folder}\n${USAGE}`);
    return 2;
  }
  const db = openDatabase(agents.dbPath);
  try {
    const result = syncNightShiftLog(db, nightShiftTarget(agents.runsDir, folder, rules), {
      rebuild: true,
      nowMs: now(),
    });
    if (result.status === "busy") {
      io.err(`another writer is updating ${result.path}; try again in a moment`);
      return 1;
    }
    io.out(`night-shift log for ${folder}: ${result.path} (${String(result.added)} lines)`);
    return 0;
  } finally {
    db.close();
  }
}

await runIfMain(import.meta.url, () => {
  process.exitCode = nightLogCli(process.argv.slice(2), process.env, {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
  return Promise.resolve();
});
