import { runIfMain } from "@night-watch/shared";
import { modelFromConfig } from "../app.js";
import { readAgentsConfig } from "../config/env.js";
import { openDatabase } from "../db/database.js";
import { readReportConfig, type ReportConfig } from "./config.js";
import type { DeliveryChannel } from "./delivery.js";
import { generateMorningReport } from "./generate.js";
import { isNightId, reportNightId } from "./night.js";
import { reportChannels } from "./trigger.js";

export interface CliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const USAGE =
  "usage: npm run report -- [--night YYYY-MM-DD] [--no-model] [--no-deliver] [--resend]";

/**
 * `npm run report`: writes (or rewrites) the morning report for a night, the latest by default,
 * and delivers it to the configured channels. A channel that already has the night is skipped
 * unless `--resend` is given. Returns the exit code.
 */
export async function reportCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  io: CliIo,
  now: () => number = Date.now,
  channelsFor: (config: ReportConfig) => DeliveryChannel[] = reportChannels,
): Promise<number> {
  const agents = readAgentsConfig(env);
  const config = readReportConfig(env);
  // NW_NIGHT_ID names the night when it is a date, the same night the run log folder uses.
  let nightId = reportNightId(agents.nightId, now(), config.night);
  let useModel = true;
  let deliver = true;
  let resend = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--night") {
      nightId = args[(i += 1)] ?? "";
    } else if (arg === "--no-model") {
      useModel = false;
    } else if (arg === "--no-deliver") {
      deliver = false;
    } else if (arg === "--resend") {
      resend = true;
    } else {
      io.err(USAGE);
      return 2;
    }
  }
  if (!isNightId(nightId)) {
    io.err(`not a night id: ${nightId}\n${USAGE}`);
    return 2;
  }
  const model = useModel
    ? modelFromConfig(agents)
    : { provider: undefined, reason: "--no-model was given" };
  const db = openDatabase(agents.dbPath);
  try {
    const report = await generateMorningReport({
      db,
      nightId,
      rules: config.night,
      runsDir: config.runsDir,
      truthDir: config.truthDir,
      provider: model.provider,
      disabledReason: model.reason,
      maxModelCalls: config.maxModelCalls,
      channels: deliver ? channelsFor(config) : [],
      now,
      resend,
    });
    io.out(`morning report for night ${nightId}: ${report.reportPath} (${report.writer.kind})`);
    for (const d of report.deliveries) io.out(`  ${d.channel}: ${d.status} (${d.detail})`);
    return report.deliveries.some((d) => d.status === "failed") ? 1 : 0;
  } finally {
    db.close();
  }
}

await runIfMain(import.meta.url, async () => {
  process.exitCode = await reportCli(process.argv.slice(2), process.env, {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
});
