import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  findBinary,
  fixedPath,
  isExecutableFile,
  searchDirs,
  type IsExecutable,
  type StatDir,
} from "../fixer/binaries.js";
import type { ExecResult } from "../fixer/exec.js";

/** The `NW_MODEL` prefix that runs the agents through the signed-in `claude` CLI (Claude Code). */
export const CLAUDE_CODE_VENDOR = "claude-code";
export const CLAUDE_CODE_PREFIX = `${CLAUDE_CODE_VENDOR}:`;

/** The only variables the `claude` child gets from our environment (PATH is rebuilt, never copied). */
export const CLAUDE_ENV_ALLOWLIST: readonly string[] = [
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "TMPDIR",
];

/** An error from a Claude Code call whose message is safe to log and show in the morning report. */
export class ClaudeCodeError extends Error {
  override readonly name = "ClaudeCodeError";
}

/** Where `claude` is, or why it can't be used. */
export type ClaudeLookup = { readonly bin: string } | { readonly problem: string };

export interface ClaudeLookupOptions {
  readonly stat?: StatDir;
  readonly isExecutable?: IsExecutable;
}

/**
 * Finds the `claude` binary once, at start-up: `NW_CLAUDE_BIN` (an absolute path to an executable
 * file) when set, else the fixed system directories and the trusted entries of `PATH`.
 */
export function findClaudeBinary(
  env: NodeJS.ProcessEnv,
  options: ClaudeLookupOptions = {},
): ClaudeLookup {
  const isExecutable = options.isExecutable ?? isExecutableFile;
  const override = env.NW_CLAUDE_BIN?.trim() ?? "";
  if (override !== "") {
    if (isAbsolute(override) && isExecutable(override)) return { bin: override };
    return { problem: "NW_CLAUDE_BIN is not an absolute path to an executable file" };
  }
  const bin = findBinary("claude", searchDirs(env, options.stat), isExecutable);
  return bin === undefined
    ? { problem: "the claude CLI (Claude Code) was not found on PATH" }
    : { bin };
}

/**
 * The child's whole environment: the allowlisted variables and a fixed PATH (system directories and
 * the binary's own). No API keys, base URLs, cloud-provider switches or Night Watch secrets, so
 * Claude Code can only use its own plan sign-in.
 */
export function claudeChildEnv(env: NodeJS.ProcessEnv, bin: string): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { PATH: fixedPath([bin]) };
  for (const name of CLAUDE_ENV_ALLOWLIST) {
    const value = env[name];
    if (value !== undefined && value !== "") child[name] = value;
  }
  return child;
}

/**
 * The `claude` arguments for one call. The prompt goes on stdin and the instructions in a file, so
 * neither is in argv. No tools, no MCP servers, no settings, hooks, skills or CLAUDE.md, no saved
 * session. `--bare` is not used: it skips the plan sign-in.
 */
export function claudeArgs(
  model: string,
  systemPromptFile: string,
  schema: Readonly<Record<string, unknown>> | undefined,
): string[] {
  return [
    "-p",
    "--model",
    model,
    "--output-format",
    "json",
    "--no-session-persistence",
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--safe-mode",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--system-prompt-file",
    systemPromptFile,
    ...(schema === undefined ? [] : ["--json-schema", JSON.stringify(schema)]),
  ];
}

const cliResultSchema = z.object({
  type: z.literal("result"),
  subtype: z.string().optional(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
  api_error: z.string().nullish(),
  usage: z
    .object({ input_tokens: z.number().optional(), output_tokens: z.number().optional() })
    .optional(),
});

type CliResult = z.infer<typeof cliResultSchema>;

/** What one successful call returns to Omega. */
export interface ClaudeAnswer {
  readonly content: string;
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
}

const SIGNED_OUT_HINTS = [
  "not logged in",
  "/login",
  "log in",
  "not signed in",
  "sign in",
  "authentication",
  "oauth",
  "credential",
];
const LIMIT_HINTS = ["usage limit", "rate limit", "rate_limit", "limit reached", "quota", "429"];
/** A short machine code from the CLI (`connection_failed`), safe to show as it is. */
const SAFE_CODE = /^[a-z][a-z_]{0,39}$/;

function parseResult(stdout: string): CliResult | undefined {
  try {
    const checked = cliResultSchema.safeParse(JSON.parse(stdout.trim()));
    return checked.success ? checked.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why a call failed, in our own words: only a fixed category and a short machine code, never the
 * CLI's free text or stderr, which could hold account details or tokens.
 */
export function failureMessage(exitCode: number, text: string, code?: string | null): string {
  const lower = text.toLowerCase();
  if (SIGNED_OUT_HINTS.some((hint) => lower.includes(hint)))
    return "Claude Code is not signed in (run claude and sign in on this machine)";
  if (LIMIT_HINTS.some((hint) => lower.includes(hint)))
    return "Claude Code hit a usage or rate limit";
  const tag = code !== undefined && code !== null && SAFE_CODE.test(code) ? `, ${code}` : "";
  return `Claude Code failed (exit ${String(exitCode)}${tag})`;
}

/**
 * Turns the CLI's JSON result into the answer Omega gets: the structured output as JSON text when
 * a schema was sent, else the result text. Timeouts, a missing binary, a non-zero exit, an error
 * result and output that is not the CLI's JSON throw a {@link ClaudeCodeError}.
 */
export function parseClaudeOutput(result: ExecResult, timeoutMs: number): ClaudeAnswer {
  if (result.timedOut)
    throw new ClaudeCodeError(`Claude Code timed out after ${String(timeoutMs)} ms`);
  const parsed = parseResult(result.stdout);
  if (parsed === undefined) {
    if (result.exitCode === 127 && result.stdout.trim() === "")
      throw new ClaudeCodeError("Claude Code could not be started");
    if (result.exitCode !== 0)
      throw new ClaudeCodeError(failureMessage(result.exitCode, result.stderr));
    throw new ClaudeCodeError("Claude Code returned output that is not JSON");
  }
  if (parsed.is_error === true || result.exitCode !== 0) {
    const text = `${parsed.result ?? ""}\n${result.stderr}`;
    const code = parsed.api_error ?? (parsed.subtype === "success" ? undefined : parsed.subtype);
    throw new ClaudeCodeError(failureMessage(result.exitCode, text, code));
  }
  const content =
    parsed.structured_output === undefined
      ? (parsed.result ?? "")
      : JSON.stringify(parsed.structured_output);
  const input = parsed.usage?.input_tokens;
  const output = parsed.usage?.output_tokens;
  return input === undefined || output === undefined
    ? { content }
    : { content, usage: { inputTokens: input, outputTokens: output } };
}
