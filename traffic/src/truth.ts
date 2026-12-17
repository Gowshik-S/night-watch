import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { trafficTruthLineSchema, type TrafficTruthLine } from "@night-watch/shared";

/** Ground truth for scoring the agents afterwards. The agents must never read this file. */
export const TRUTH_FILE = "traffic-truth.jsonl";

/** Validates and appends one wave's truth line. */
export function appendTruth(dir: string, line: TrafficTruthLine): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, TRUTH_FILE), `${JSON.stringify(trafficTruthLineSchema.parse(line))}\n`);
}
