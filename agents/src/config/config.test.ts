import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanTempDirs, tempDir } from "../testing/support.js";
import { DEFAULT_MODEL, readAgentsConfig } from "./env.js";
import { DEFAULT_THRESHOLDS, loadThresholds, withThresholds } from "./thresholds.js";

afterEach(cleanTempDirs);

describe("readAgentsConfig", () => {
  it("uses safe defaults and disables the model without a key", () => {
    const config = readAgentsConfig({});
    expect(config).toMatchObject({
      model: DEFAULT_MODEL,
      callsPerIncident: 8,
      callsPerHour: 200,
      modelTimeoutMs: 30_000,
      internalUrl: undefined,
      internalToken: undefined,
      concurrency: 4,
    });
    expect(config.modelDisabledReason).toBe(
      "ANTHROPIC_API_KEY is not set, so decisions use the rule-based fallback",
    );
  });

  it("reads every setting and treats empty values as unset", () => {
    const config = readAgentsConfig({
      NW_DB_PATH: "/data/nw.db",
      NW_LOG_DIR: "/logs",
      DEMO_SHOP_INTERNAL_URL: "http://demo-shop:3100",
      NW_INTERNAL_TOKEN: " a-long-enough-token-0123456789abcdef ",
      NW_MODEL: "anthropic:claude-sonnet-4-6",
      ANTHROPIC_API_KEY: "key",
      NW_MODEL_CALLS_PER_INCIDENT: "3",
      NW_MODEL_CALLS_PER_HOUR: "",
      NW_MODEL_TIMEOUT_MS: "5000",
      NW_THRESHOLDS_FILE: "/etc/t.json",
    });
    expect(config).toMatchObject({
      dbPath: "/data/nw.db",
      logDir: "/logs",
      internalUrl: "http://demo-shop:3100",
      internalToken: "a-long-enough-token-0123456789abcdef",
      internalTokenProblem: undefined,
      model: "anthropic:claude-sonnet-4-6",
      modelDisabledReason: undefined,
      callsPerIncident: 3,
      callsPerHour: 200,
      modelTimeoutMs: 5_000,
      thresholdsFile: "/etc/t.json",
    });
    expect(() => readAgentsConfig({ NW_MODEL_TIMEOUT_MS: "10" })).toThrow();
    expect(readAgentsConfig({ NW_INTERNAL_TOKEN: "short" }).internalToken).toBeUndefined();
    // The same rule as the demo shop: the .env.example placeholder is never used as a token.
    const placeholder = readAgentsConfig({
      NW_INTERNAL_TOKEN: "replace-with-the-output-of-openssl-rand-hex-32",
    });
    expect(placeholder.internalToken).toBeUndefined();
    expect(placeholder.internalTokenProblem).toMatch(/placeholder/);
  });

  it("rejects a model that is not vendor:model", () => {
    expect(() => readAgentsConfig({ NW_MODEL: "claude-haiku" })).toThrow(/vendor:model/);
    expect(() => readAgentsConfig({ NW_MODEL: "anthropic:" })).toThrow(/vendor:model/);
    expect(
      readAgentsConfig({ NW_MODEL: "openai:gpt-4o-mini" }).modelDisabledReason,
    ).toBeUndefined();
  });
});

describe("thresholds", () => {
  it("replaces some defaults and validates the result", () => {
    expect(withThresholds({ sentinel: { visitorRps: 9 } }).sentinel).toMatchObject({
      visitorRps: 9,
      windowMs: 10_000,
    });
    expect(() => withThresholds({ sentinel: { bucketMs: 5_000, windowMs: 1_000 } })).toThrow(
      /windowMs/,
    );
    expect(() =>
      withThresholds({ policy: { minDurationSeconds: 100, maxDurationSeconds: 10 } }),
    ).toThrow(/maxDurationSeconds/);
    expect(() => withThresholds({ sentinel: { windowRetentionMs: 1_000 } })).toThrow(
      /windowRetentionMs/,
    );
  });

  it("loads overrides from a JSON file, or the defaults without one", () => {
    expect(loadThresholds(undefined)).toBe(DEFAULT_THRESHOLDS);
    expect(loadThresholds(" ")).toBe(DEFAULT_THRESHOLDS);
    const file = join(tempDir(), "thresholds.json");
    writeFileSync(file, JSON.stringify({ policy: { minConfidenceToBlock: 0.9 } }));
    expect(loadThresholds(file).policy.minConfidenceToBlock).toBe(0.9);
    writeFileSync(file, JSON.stringify({ policy: { minConfidenceToBlock: 2 } }));
    expect(() => loadThresholds(file)).toThrow();
    writeFileSync(file, JSON.stringify({ sentinal: {} }));
    expect(() => loadThresholds(file)).toThrow();
  });
});
