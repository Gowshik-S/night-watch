/**
 * `npm run demo:pull-the-plug`: the crash-safety demo for the video. Starts the demo shop and the
 * agents, sends a bot flood, pulls the plug on the agents (SIGKILL) in the middle of an incident,
 * starts them again and prints the lines that show the incident picked up where it stopped.
 *
 * Everything runs on this machine with fake data; no API key is needed (rule-based decisions).
 * The night's run log is kept in runs/pull-the-plug/night-watch.log, and the short night-shift log
 * beside it (night-shift.log, started over for each demo's fresh database).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig, startShop } from "../demo-shop/src/index.js";
import { nightLogPath } from "../agents/src/lifecycle.js";
import { NIGHT_SHIFT_FILE, readNightShiftLines } from "../agents/src/night-shift/writer.js";
import { pullThePlug, readLog, spawnAgents, waitForLog } from "../agents/src/testing/child.js";
import { runTraffic } from "../traffic/src/index.js";

const TOKEN = "pull-the-plug-demo-token-0123456789abcdef";
const NIGHT = "pull-the-plug";
const RUNS = join(process.cwd(), "runs");
const MARKERS =
  /stopped without a clean shutdown|was stopped at step|picked up again|cut off mid-call|workflow finished|started \(pid|stopped cleanly/;

const say = (text: string): void => {
  process.stdout.write(`\n>>> ${text}\n`);
};

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nw-pull-the-plug-"));
  const logDir = join(dir, "logs");
  const logPath = nightLogPath(RUNS, NIGHT);
  const shop = await startShop(
    readConfig({
      PORT: "0",
      HOST: "127.0.0.1",
      NW_LOG_DIR: logDir,
      NW_INTERNAL_PORT: "0",
      NW_INTERNAL_TOKEN: TOKEN,
    }),
  );
  const thresholds = join(dir, "thresholds.json");
  writeFileSync(
    thresholds,
    JSON.stringify({ sentinel: { windowMs: 30_000, reanalyseAfterMs: 0 }, policy: {} }),
  );
  const env = {
    NW_DB_PATH: join(dir, "data", "night-watch.db"),
    NW_LOG_DIR: logDir,
    NW_RUNS_DIR: RUNS,
    NW_NIGHT_ID: NIGHT,
    // The night-shift log's HH:MM use your NW_TIMEZONE (UTC when it is not set).
    NW_TIMEZONE: process.env.NW_TIMEZONE ?? "UTC",
    NW_THRESHOLDS_FILE: thresholds,
    NW_POLL_MS: "250",
    DEMO_SHOP_INTERNAL_URL: shop.internalUrl ?? "",
    NW_INTERNAL_TOKEN: TOKEN,
    // Each step takes 2 s, so there is time to pull the plug in the middle of an incident.
    NW_DEMO_STEP_DELAY_MS: "2000",
  };
  try {
    say("starting the agents and sending a bot flood at the demo shop");
    let from = readLog(logPath).length;
    let agents = spawnAgents(env);
    await runTraffic({
      target: new URL(shop.publicUrl),
      pattern: "bot-flood",
      schedule: false,
      intensity: 1,
      durationMs: 3_000,
      seed: 7,
      maxRps: 100,
      maxRequests: 1_000,
      strict: false,
      concurrency: 20,
      truthDir: join(dir, "truth"),
      allowRemote: false,
      sshDrill: undefined,
      sshTarget: { host: "127.0.0.1", port: 2222 },
    });
    const line = await waitForLog(logPath, /step 2 of 4 \(decide\) started/, agents, { from });
    process.stdout.write(`${line}\n`);
    say("pulling the plug: kill -9 on the agents process, mid-incident");
    await pullThePlug(agents);

    say("starting the agents again");
    from = readLog(logPath).length;
    agents = spawnAgents(env);
    await waitForLog(logPath, /picked up again from step/, agents, { from });
    await waitForLog(logPath, /incident workflow finished/, agents, { from, timeoutMs: 60_000 });
    agents.process.kill("SIGTERM");
    await agents.exited;

    say(`what the run log says (${logPath}):`);
    for (const text of readLog(logPath).slice(from).split("\n"))
      if (MARKERS.test(text)) process.stdout.write(`${text}\n`);
    const shiftDir = join(RUNS, NIGHT);
    say(`the night-shift log (${join(shiftDir, NIGHT_SHIFT_FILE)}):`);
    for (const text of readNightShiftLines(shiftDir)) process.stdout.write(`${text}\n`);
  } finally {
    await shop.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
