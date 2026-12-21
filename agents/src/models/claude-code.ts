import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  messageToText,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@future-agi/omega-core";
import { nodeExec, type Exec } from "../fixer/exec.js";
import { CLAUDE_CODE_PREFIX, claudeArgs, claudeChildEnv, parseClaudeOutput } from "./claude-cli.js";

export interface ClaudeCodeModelOptions {
  /** The `NW_MODEL` value agents select the provider by, e.g. `claude-code:claude-sonnet-5-5`. */
  readonly id: string;
  /** The absolute path of the `claude` binary, found at start-up. */
  readonly bin: string;
  /** The longest one call may take; then the child's whole process group is killed. */
  readonly timeoutMs: number;
  /** The environment the child's allowlisted variables come from (default: this process's). */
  readonly env?: NodeJS.ProcessEnv;
  /** Runs the child (tests may wrap it). */
  readonly exec?: Exec;
}

const DEFAULT_INSTRUCTIONS = "Answer the request.";
const SPEAKERS: Readonly<Record<string, string>> = {
  user: "User",
  assistant: "Assistant",
  tool: "Tool result",
};

/** True for a provider made by {@link claudeCodeModel} (its id has the `claude-code:` prefix). */
export function isClaudeCodeProvider(provider: ModelProvider): boolean {
  return provider.id.startsWith(CLAUDE_CODE_PREFIX);
}

const isInstruction = (message: Message): boolean =>
  message.role === "system" || message.role === "developer";

/**
 * The instructions and the prompt for one call: system and developer messages become the system
 * prompt (the agent's instructions when there are none); a lone user message is sent as it is, and
 * a longer conversation (a repair turn) as a plain transcript.
 */
export function promptFrom(request: ModelRequest): { system: string; prompt: string } {
  const system = request.messages.filter(isInstruction).map(messageToText).join("\n\n").trim();
  const turns = request.messages.filter((message) => !isInstruction(message));
  const only = turns.length === 1 ? turns[0] : undefined;
  const prompt =
    only?.role === "user"
      ? messageToText(only)
      : turns.map((m) => `${SPEAKERS[m.role] ?? "User"}:\n${messageToText(m)}`).join("\n\n");
  const fallback = request.agent.instructions.trim();
  return { system: system || fallback || DEFAULT_INSTRUCTIONS, prompt };
}

function abortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new DOMException("The call was aborted", "AbortError");
}

/**
 * A model provider that runs the official `claude` CLI, signed in to the user's Claude plan, as a
 * child process. Omega stays in charge (agents, `runJson`, schema checks, repairs); this only
 * answers one model request. It never reads or sends a token itself: the child gets an allowlisted
 * environment, the prompt on stdin, an empty temporary working folder, and is killed with its whole
 * process group on timeout or abort.
 */
export function claudeCodeModel(options: ClaudeCodeModelOptions): ModelProvider {
  const model = options.id.slice(CLAUDE_CODE_PREFIX.length);
  const exec = options.exec ?? nodeExec;
  const env = claudeChildEnv(options.env ?? process.env, options.bin);
  return {
    id: options.id,
    requestModel: model,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.signal?.aborted === true) throw abortError(request.signal);
      const { system, prompt } = promptFrom(request);
      const root = await mkdtemp(join(tmpdir(), "nw-claude-"));
      try {
        const work = join(root, "work");
        await mkdir(work, { mode: 0o700 });
        const systemFile = join(root, "system-prompt.txt");
        await writeFile(systemFile, system, { mode: 0o600 });
        const result = await exec(
          options.bin,
          claudeArgs(model, systemFile, request.responseFormat?.schema),
          {
            cwd: work,
            env,
            timeoutMs: options.timeoutMs,
            input: prompt,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          },
        );
        if (result.cancelled === true) throw abortError(request.signal);
        return parseClaudeOutput(result, options.timeoutMs);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}
