import { expect, it } from "vitest";
import { TRAFFIC_PATTERNS, isTrafficPattern } from "./index.js";

it("recognises the five traffic patterns and nothing else", () => {
  expect(TRAFFIC_PATTERNS).toHaveLength(5);
  expect(TRAFFIC_PATTERNS.every(isTrafficPattern)).toBe(true);
  expect(isTrafficPattern("ddos")).toBe(false);
});
