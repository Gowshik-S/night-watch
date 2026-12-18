/**
 * The pull-the-plug test: the agents process runs as a real child, is killed with SIGKILL inside a
 * Sentinel poll, during analyse, inside respond between the shop's answer and recording it, and
 * between two steps, and is started again each time. Afterwards every incident has finished,
 * nothing was applied twice, and every log line was counted exactly once.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readConfig, startShop, type RunningShop } from "../../demo-shop/src/index.js";
import { nightLogPath } from "./lifecycle.js";
import { appendLog, cleanTempDirs, logLine, tempDir, testThresholds } from "./testing/support.js";
import {
  pullThePlug,
  readLog,
  spawnAgents,
  waitForLog,
  type AgentsChild,
} from "./testing/child.js";

const TOKEN = "crash-test-internal-token-0123456789-abcdef";
const NIGHT = "crash-test-night";
const VISITORS = ["v-flood-a", "v-flood-b", "v-flood-c"];
const ADDRESSES = ["192.0.2.21", "198.51.100.22", "203.0.113.23"];
const LINES_PER_VISITOR = 200;

let shop: RunningShop;
let dir: string;
let env: Record<string, string>;
let logPath: string;
let lastSeq = 0;

beforeAll(async () => {
  dir = tempDir("nw-crash-");
  const logDir = join(dir, "logs");
  shop = await startShop(
    readConfig({
      PORT: "0",
      HOST: "127.0.0.1",
      NW_LOG_DIR: join(dir, "shop-logs"),
      NW_INTERNAL_PORT: "0",
      NW_INTERNAL_TOKEN: TOKEN,
    }),
  );
  // A bot flood from three visitors, written before the agents start: 20 requests/s each.
  const base = Date.parse("2026-12-18T02:00:00.000Z");
  const lines = VISITORS.flatMap((visitor, v) =>
    Array.from({ length: LINES_PER_VISITOR }, (_, i) =>
      logLine({
        ts: new Date(base + i * 50).toISOString(),
        visitor_id: visitor,
        address: ADDRESSES[v] ?? "192.0.2.1",
        user_agent_class: "script",
      }),
    ),
  ).sort((a, b) => a.seq - b.seq);
  lastSeq = lines.at(-1)?.seq ?? 0;
  appendLog(logDir, lines);
  const thresholdsFile = join(dir, "thresholds.json");
  writeFileSync(thresholdsFile, JSON.stringify(testThresholds()));
  env = {
    NW_DB_PATH: join(dir, "data", "night-watch.db"),
    NW_LOG_DIR: logDir,
    NW_RUNS_DIR: join(dir, "runs"),
    NW_NIGHT_ID: NIGHT,
    NW_THRESHOLDS_FILE: thresholdsFile,
    NW_POLL_MS: "100",
    NW_WORKFLOW_CONCURRENCY: "1",
    DEMO_SHOP_INTERNAL_URL: shop.internalUrl ?? "",
    NW_INTERNAL_TOKEN: TOKEN,
  };
  logPath = nightLogPath(join(dir, "runs"), NIGHT);
});

afterAll(async () => {
  await shop.close();
  cleanTempDirs();
});

function start(extra: Record<string, string> = {}): { child: AgentsChild; from: number } {
  return { from: readLog(logPath).length, child: spawnAgents({ ...env, ...extra }) };
}

function query<T>(sql: string): T[] {
  const db = new DatabaseSync(env.NW_DB_PATH ?? "", { readOnly: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

/** True once every incident has a decision and every workflow has finished. */
function allFinished(): boolean {
  const [row] = query<{ incidents: number; open: number; unfinished: number }>(
    `SELECT (SELECT count(*) FROM incidents) AS incidents,
       (SELECT count(*) FROM incidents WHERE decided_revision < revision AND status <> 'closed') AS open,
       (SELECT count(*) FROM workflow_checkpoints WHERE status <> 'finished') AS unfinished`,
  );
  return (
    row !== undefined && row.incidents >= VISITORS.length && row.open === 0 && row.unfinished === 0
  );
}

async function waitUntil(check: () => boolean, child: AgentsChild, timeoutMs = 30_000) {
  const started = Date.now();
  while (!check()) {
    if (child.process.exitCode !== null) throw new Error(`child exited:\n${child.stderr()}`);
    if (Date.now() - started > timeoutMs) throw new Error(`timed out:\n${child.stderr()}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Waits until the child killed itself with SIGKILL at its test crash point. */
async function killedItself(child: AgentsChild, timeoutMs = 30_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`the child did not kill itself:\n${child.stderr()}`));
    }, timeoutMs);
  });
  try {
    const { signal } = await Promise.race([child.exited, timeout]);
    expect(signal).toBe("SIGKILL");
  } finally {
    clearTimeout(timer);
  }
}

describe("pull the plug", () => {
  it("resumes every incident after SIGKILL with nothing done twice and no log line lost", async () => {
    // 0. Killed inside Sentinel's first poll, after the counts and incidents are written and before
    //    the log cursor is saved: the transaction never commits, so nothing of it is kept.
    let run = start({ NW_TEST_CRASH_POINT: "sentinel_before_cursor_save" });
    await killedItself(run.child);
    expect(readLog(logPath)).toMatch(/test crash point reached: sentinel_before_cursor_save/);
    expect(query<{ n: number }>("SELECT count(*) AS n FROM traffic_windows")[0]?.n).toBe(0);
    expect(query<{ n: number }>("SELECT count(*) AS n FROM incidents")[0]?.n).toBe(0);

    // 1. Killed in the middle of analyse (each step takes 1.5 s, so it is mid-call).
    run = start({ NW_DEMO_STEP_DELAY_MS: "1500" });
    await waitForLog(logPath, /step 1 of 4 \(analyse\) started/, run.child, run);
    await pullThePlug(run.child);

    // 2. Restarted: it picks the incident up at analyse; killed in respond's most dangerous moment,
    //    after the shop applied the limit and before Night Watch recorded the shop's answer.
    run = start({ NW_TEST_CRASH_POINT: "responder_after_shop_put" });
    await waitForLog(logPath, /picked up again from step 1 of 4 \(analyse\)/, run.child, run);
    await killedItself(run.child);
    const cutOff = query<{ action_id: string; target: string }>(
      "SELECT action_id, target FROM actions WHERE status = 'starting'",
    );
    expect(cutOff).toHaveLength(1);
    expect(shop.limits.list().map((l) => l.action_id)).toEqual([cutOff[0]?.action_id]);

    // 3. Restarted: respond was cut off mid-call, so the shop is checked before it runs again.
    //    Then it is killed between two steps (each checkpoint is followed by a 1.5 s pause).
    run = start({ NW_DEMO_STEP_PAUSE_MS: "1500" });
    await waitForLog(logPath, /picked up again from step 3 of 4 \(respond\)/, run.child, run);
    await waitForLog(logPath, /respond step was cut off mid-call/, run.child, run);
    await waitForLog(logPath, /checkpoint saved, next is step 3 of 4 \(respond\)/, run.child, run);
    await pullThePlug(run.child);

    // 4. Restarted with no delays: it finishes the night, then stops cleanly on SIGTERM.
    run = start();
    await waitForLog(logPath, /picked up again from step 3 of 4 \(respond\)/, run.child, run);
    await waitUntil(allFinished, run.child);
    run.child.process.kill("SIGTERM");
    expect((await run.child.exited).code).toBe(0);

    const log = readLog(logPath);
    expect(
      log.match(/detected that night watch was stopped without a clean shutdown/g),
    ).toHaveLength(4);
    expect(log).toMatch(/stopped cleanly/);
    expect(log).toMatch(/warning: demo\/test settings are on \(NW_TEST_CRASH_POINT=/);

    // Every workflow finished, and the resumes are on record for the dashboard.
    expect(
      query<{ status: string }>("SELECT status FROM workflow_checkpoints").every(
        (r) => r.status === "finished",
      ),
    ).toBe(true);
    const resumed = query<{ data: string }>(
      "SELECT data FROM events WHERE type = 'incident_resumed'",
    ).map((r) => JSON.parse(r.data) as Record<string, unknown>);
    expect(resumed.map((d) => [d.step, d.step_index, d.total_steps])).toEqual(
      expect.arrayContaining([
        ["analyse", 1, 4],
        ["respond", 3, 4],
      ]),
    );
    expect(
      query("SELECT id FROM events WHERE type = 'process_stopped_detected'").length,
    ).toBeGreaterThanOrEqual(4);
    // The limit cut off after the shop's answer was settled from the shop, not sent twice.
    const reconciled = query<{ action_id: string }>(
      "SELECT action_id FROM events WHERE type = 'action_reconciled'",
    );
    expect(reconciled.map((e) => e.action_id)).toEqual([cutOff[0]?.action_id]);
    expect(query("SELECT id FROM events WHERE type = 'workflow_step_indeterminate'")).toHaveLength(
      1,
    );

    // One decision per incident revision, and each action applied exactly once.
    const doneEvents = query<{ action_id: string; n: number }>(
      `SELECT action_id, count(*) AS n FROM events
       WHERE type IN ('action_done', 'action_reconciled') GROUP BY action_id`,
    );
    expect(doneEvents.length).toBeGreaterThanOrEqual(VISITORS.length);
    expect(doneEvents.every((e) => e.n === 1)).toBe(true);
    const actions = query<{ action_id: string; target: string; status: string }>(
      "SELECT action_id, target, status FROM actions WHERE kind = 'slow_down' OR kind = 'trap'",
    );
    expect(actions.filter((a) => a.status === "starting")).toEqual([]);
    const [dupes] = query<{ n: number }>(
      "SELECT count(*) AS n FROM (SELECT decision_key FROM decisions GROUP BY decision_key HAVING count(*) > 1)",
    );
    expect(dupes?.n).toBe(0);

    // The shop holds one limit per flooding visitor, each one an action Night Watch recorded once.
    // Each flooding visitor was limited exactly once. Short test limits may already have expired in
    // the shop; the ones still there are each an action Night Watch recorded as applied.
    expect(actions.map((a) => a.target).sort()).toEqual(VISITORS);
    expect(actions.every((a) => a.status === "done" || a.status === "expired")).toBe(true);
    const limits = shop.limits.list();
    const applied = new Set(actions.map((a) => a.action_id));
    expect(new Set(limits.map((l) => l.visitor_id)).size).toBe(limits.length);
    for (const limit of limits) expect(applied.has(limit.action_id)).toBe(true);

    // Log cursor continuity: every request line counted exactly once, none skipped.
    const [counted] = query<{ n: number }>(
      "SELECT sum(requests) AS n FROM traffic_windows WHERE subject_kind = 'visitor'",
    );
    expect(counted?.n).toBe(VISITORS.length * LINES_PER_VISITOR);
    const [boot] = query<{ max_seq: number }>("SELECT max_seq FROM log_boots");
    expect(boot?.max_seq).toBe(lastSeq);
  }, 120_000);
});
