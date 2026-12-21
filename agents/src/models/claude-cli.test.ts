import { join } from "node:path";
import { describe, expect, it, afterEach } from "vitest";
import { fakeClaude } from "../testing/fake-claude.js";
import { cleanTempDirs } from "../testing/support.js";
import {
  CLAUDE_ENV_ALLOWLIST,
  ClaudeCodeError,
  claudeArgs,
  claudeChildEnv,
  failureMessage,
  findClaudeBinary,
  parseClaudeOutput,
} from "./claude-cli.js";

afterEach(cleanTempDirs);

const run = (stdout: string, exitCode = 0, stderr = "", timedOut = false) => ({
  exitCode,
  stdout,
  stderr,
  timedOut,
});
const result = (fields: Record<string, unknown>) => JSON.stringify({ type: "result", ...fields });

describe("findClaudeBinary", () => {
  it("finds claude on a trusted PATH entry", () => {
    const fake = fakeClaude("ok");
    const bin = join(fake.dir, "claude");
    expect(findClaudeBinary({ PATH: fake.dir }, { isExecutable: (f) => f === bin })).toEqual({
      bin,
    });
    expect(findClaudeBinary({ PATH: "" }, { isExecutable: () => false })).toEqual({
      problem: "the claude CLI (Claude Code) was not found on PATH",
    });
  });

  it("uses NW_CLAUDE_BIN when it is an absolute executable, and refuses anything else", () => {
    const fake = fakeClaude("ok");
    expect(findClaudeBinary({ NW_CLAUDE_BIN: ` ${fake.bin} ` })).toEqual({ bin: fake.bin });
    const refused = { problem: "NW_CLAUDE_BIN is not an absolute path to an executable file" };
    expect(findClaudeBinary({ NW_CLAUDE_BIN: "claude" })).toEqual(refused);
    expect(findClaudeBinary({ NW_CLAUDE_BIN: join(fake.dir, "missing") })).toEqual(refused);
  });
});

describe("claudeChildEnv", () => {
  it("keeps only the allowlist and rebuilds PATH", () => {
    const env = claudeChildEnv(
      {
        PATH: "/evil",
        HOME: "/h",
        USER: "u",
        LOGNAME: "u",
        LANG: "C",
        TMPDIR: "/t",
        TERM: "xterm",
        ANTHROPIC_API_KEY: "k",
        ANTHROPIC_AUTH_TOKEN: "t",
        ANTHROPIC_BASE_URL: "http://x",
        CLAUDE_CODE_USE_BEDROCK: "1",
        NW_INTERNAL_TOKEN: "n",
        USER_EMPTY: "",
      },
      "/usr/bin/claude",
    );
    expect(Object.keys(env).sort()).toEqual(["PATH", ...CLAUDE_ENV_ALLOWLIST].sort());
    expect(env.PATH?.split(":")).not.toContain("/evil");
    expect(claudeChildEnv({ HOME: "" }, "/usr/bin/claude").HOME).toBeUndefined();
  });
});

describe("claudeArgs", () => {
  it("turns every tool, MCP server and setting off, and adds the schema only when given", () => {
    const plain = claudeArgs("claude-sonnet-5-5", "/tmp/s.txt", undefined);
    expect(plain).toEqual(
      expect.arrayContaining([
        "-p",
        "--output-format",
        "json",
        "--safe-mode",
        "--strict-mcp-config",
      ]),
    );
    expect(plain).not.toContain("--json-schema");
    expect(plain).not.toContain("--bare");
    const typed = claudeArgs("m", "/tmp/s.txt", { type: "object" });
    expect(typed.slice(-2)).toEqual(["--json-schema", '{"type":"object"}']);
  });
});

describe("parseClaudeOutput", () => {
  it("returns structured output as JSON text, else the result text, with usage when complete", () => {
    expect(
      parseClaudeOutput(run(result({ result: "", structured_output: { a: 1 } })), 1_000),
    ).toEqual({ content: '{"a":1}' });
    expect(
      parseClaudeOutput(
        run(result({ result: "hi", usage: { input_tokens: 3, output_tokens: 4 } })),
        1_000,
      ),
    ).toEqual({ content: "hi", usage: { inputTokens: 3, outputTokens: 4 } });
    expect(parseClaudeOutput(run(result({})), 1_000)).toEqual({ content: "" });
  });

  it.each([
    [run("", 0, "", true), "Claude Code timed out after 1000 ms"],
    [run("", 127, "spawn ENOENT"), "Claude Code could not be started"],
    [run("", 1, "Error: not logged in"), "Claude Code is not signed in"],
    [run("", 3, "boom"), "Claude Code failed (exit 3)"],
    [run("{}", 0), "Claude Code returned output that is not JSON"],
    [run("nope", 0), "Claude Code returned output that is not JSON"],
    [
      run(result({ is_error: true, subtype: "success", api_error: "connection_failed" }), 1),
      "Claude Code failed (exit 1, connection_failed)",
    ],
    [
      run(result({ is_error: true, subtype: "error_max_turns" }), 1),
      "Claude Code failed (exit 1, error_max_turns)",
    ],
    [run(result({ result: "ok" }), 1), "Claude Code failed (exit 1)"],
    [run(result({ is_error: true, result: "Rate limit exceeded" }), 0), "usage or rate limit"],
  ])("throws a safe error for a failed call (%#)", (given, message) => {
    expect(() => parseClaudeOutput(given, 1_000)).toThrow(ClaudeCodeError);
    expect(() => parseClaudeOutput(given, 1_000)).toThrow(message);
  });

  it("never echoes the CLI's own words or an unsafe code", () => {
    expect(failureMessage(1, "token abc123 rejected", "Bearer abc123")).toBe(
      "Claude Code failed (exit 1)",
    );
    expect(failureMessage(1, "", null)).toBe("Claude Code failed (exit 1)");
  });
});
