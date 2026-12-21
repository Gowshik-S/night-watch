import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanTempDirs, tempDir } from "../testing/support.js";
import { DEFAULT_MODEL, demoSettingsOn, modelBackendNote, readAgentsConfig } from "./env.js";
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

  it("refuses demo and test settings in production, and lists the ones that are on", () => {
    const demo = { NW_DEMO_STEP_DELAY_MS: "1500", NW_DEMO_STEP_PAUSE_MS: "500" };
    expect(() => readAgentsConfig({ ...demo, NODE_ENV: "production" })).toThrow(
      /NW_DEMO_STEP_PAUSE_MS, NW_DEMO_STEP_DELAY_MS: demo\/test settings must not be set when NODE_ENV=production/,
    );
    expect(() =>
      readAgentsConfig({ NW_TEST_CRASH_POINT: "responder_after_shop_put", NODE_ENV: "production" }),
    ).toThrow(/NW_TEST_CRASH_POINT/);
    expect(() => readAgentsConfig({ NW_TEST_CRASH_POINT: "somewhere" })).toThrow();
    // Zero means off, so it is allowed in production.
    const off = readAgentsConfig({ NW_DEMO_STEP_DELAY_MS: "0", NODE_ENV: "production" });
    expect(demoSettingsOn(off)).toEqual([]);
    expect(off.drainGraceMs).toBe(20_000);
    const on = readAgentsConfig({
      ...demo,
      NW_TEST_CRASH_POINT: "sentinel_before_cursor_save",
      NW_DRAIN_GRACE_MS: "5000",
    });
    expect(demoSettingsOn(on)).toEqual([
      "NW_DEMO_STEP_PAUSE_MS=500",
      "NW_DEMO_STEP_DELAY_MS=1500",
      "NW_TEST_CRASH_POINT=sentinel_before_cursor_save",
    ]);
    expect(on.drainGraceMs).toBe(5_000);
  });

  it("rejects a model that is not vendor:model", () => {
    expect(() => readAgentsConfig({ NW_MODEL: "claude-haiku" })).toThrow(/vendor:model/);
    expect(() => readAgentsConfig({ NW_MODEL: "anthropic:" })).toThrow(/vendor:model/);
    expect(
      readAgentsConfig({ NW_MODEL: "openai:gpt-4o-mini" }).modelDisabledReason,
    ).toBeUndefined();
  });

  it("needs no API key for claude-code, only the claude binary", () => {
    const env = { NW_MODEL: "claude-code:claude-sonnet-5-5", NW_CLAUDE_BIN: "/opt/claude" };
    const seen: NodeJS.ProcessEnv[] = [];
    const found = readAgentsConfig(env, (given) => {
      seen.push(given);
      return { bin: "/opt/claude" };
    });
    expect(found).toMatchObject({
      model: "claude-code:claude-sonnet-5-5",
      modelBackend: "claude-code",
      claudeBin: "/opt/claude",
      modelDisabledReason: undefined,
    });
    expect(seen[0]?.NW_CLAUDE_BIN).toBe("/opt/claude");
    expect(modelBackendNote(found)).toBe("model via Claude Code sign-in");
    const missing = readAgentsConfig(env, () => ({ problem: "the claude CLI was not found" }));
    expect(missing).toMatchObject({ modelBackend: "claude-code", claudeBin: undefined });
    expect(missing.modelDisabledReason).toBe(
      "the claude CLI was not found, so decisions use the rule-based fallback",
    );
    expect(modelBackendNote(missing)).toBeUndefined();
    // The anthropic: backend is unchanged and never looks for the binary.
    const api = readAgentsConfig({ ANTHROPIC_API_KEY: "k" }, () => {
      throw new Error("not called");
    });
    expect(api).toMatchObject({ modelBackend: "api", claudeBin: undefined });
    expect(modelBackendNote(api)).toBe("model via API key");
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
