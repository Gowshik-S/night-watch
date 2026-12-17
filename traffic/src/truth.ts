import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { trafficTruthLineSchema, type TrafficTruthLine } from "@night-watch/shared";

/** Ground truth for scoring the agents afterwards. The agents must never read this file. */
export const TRUTH_FILE = "traffic-truth.jsonl";
/** Its own folder, apart from the request logs the agents read. */
export const DEFAULT_TRUTH_DIR = "runs/truth";

/** Validates and appends one truth line (a wave's `started` or `ended` line). */
export function appendTruth(dir: string, line: TrafficTruthLine): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, TRUTH_FILE), `${JSON.stringify(trafficTruthLineSchema.parse(line))}\n`);
}
