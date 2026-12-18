import {
  CommandSubagentRunner,
  LocalSandbox,
  createShellSubagentProfile,
  type SubagentRunResult,
} from "@future-agi/omega-core";
import { z } from "zod";
import { tail, type Exec } from "./exec.js";

/** How a Tirion run ended, as the Fixer sees it. `cancelled`: stopped at shutdown, to resume. */
export type TirionOutcome = "succeeded" | "asked" | "timed_out" | "failed" | "cancelled";

export interface TirionRun {
  readonly outcome: TirionOutcome;
  readonly sessionId: string;
  readonly costUsd: number | null;
  /** Tirion's own outcome status and reason, when it printed a result. */
  readonly detail: string;
  readonly exitCode: number;
  readonly durationMs: number;
}

export interface TirionOptions {
  /** The program to run; `tirion` in production, a fake script in tests. */
  readonly command: string;
  /** Arguments put before Tirion's own (a fake script's path when `command` is `node`). */
  readonly commandArgs?: readonly string[];
  readonly model: string;
  readonly timeoutSeconds: number;
  /** The environment Tirion's process gets is built only from these variables. */
  readonly env: NodeJS.ProcessEnv;
  /** Extra time the sandbox allows past Tirion's own `--timeout` (default 60 s). */
  readonly graceSeconds?: number;
}

/**
 * Only what Tirion needs: PATH and HOME (for its sign-in) and its own TIRION_* settings, such as
 * the Vortex token. Never the Night Watch secrets (model keys, the internal token).
 */
export function tirionEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key === "PATH" || key === "HOME" || key.startsWith("TIRION_")) out[key] = value;
  }
  return out;
}

/** Tirion's headless arguments. The task is read from a file, never from the command line. */
export function tirionArgs(options: {
  taskFile: string;
  timeoutSeconds: number;
  model: string;
  sessionId: string;
}): string[] {
  return [
    "--prompt",
    `@${options.taskFile}`,
    "--format",
    "result-json",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(options.timeoutSeconds),
    "--build-base-model",
    options.model,
    "--reasoning-effort",
    "high",
    "--session-id",
    options.sessionId,
    // Reopens the session when a crashed run already created it, else starts it.
    "--resume-existing",
  ];
}

const resultSchema = z
  .object({
    session_id: z.string().nullish(),
    outcome: z
      .object({ status: z.string().nullish(), reason: z.string().nullish() })
      .loose()
      .nullish(),
    exit_code: z.number().nullish(),
    exit_classification: z.string().nullish(),
    error: z.unknown().optional(),
    cost: z.unknown().optional(),
    cost_usd: z.number().nullish(),
    total_cost_usd: z.number().nullish(),
  })
  .loose();
export type TirionResultJson = z.infer<typeof resultSchema>;

/** The last JSON object Tirion printed on stdout, or undefined. */
export function parseResultJson(stdout: string): TirionResultJson | undefined {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end < start) return undefined;
  try {
    const parsed = resultSchema.safeParse(JSON.parse(stdout.slice(start, end + 1)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The run's cost in US dollars, wherever this version of the result puts it. */
export function costOf(result: TirionResultJson): number | null {
  if (typeof result.cost_usd === "number") return result.cost_usd;
  if (typeof result.total_cost_usd === "number") return result.total_cost_usd;
  if (typeof result.cost === "number") return result.cost;
  if (typeof result.cost === "object" && result.cost !== null) {
    for (const key of ["total_usd", "usd", "total", "total_cost_usd"]) {
      const value = (result.cost as Record<string, unknown>)[key];
      if (typeof value === "number") return value;
    }
  }
  return null;
}

/** Maps the sandboxed run and Tirion's result JSON to the Fixer's outcome. */
export function classify(
  run: Pick<SubagentRunResult, "status" | "exitCode" | "stdout" | "stderr" | "durationMs">,
  fallbackSession: string,
): TirionRun {
  const result = parseResultJson(run.stdout);
  const sessionId = result?.session_id ?? fallbackSession;
  const costUsd = result === undefined ? null : costOf(result);
  const classification = result?.exit_classification ?? "";
  const detail = [
    result?.outcome?.status,
    result?.outcome?.reason,
    classification,
    result === undefined ? tail(run.stderr || run.stdout, 300) : undefined,
  ]
    .filter((part) => typeof part === "string" && part !== "")
    .join(": ");
  let outcome: TirionOutcome;
  if (run.status === "cancelled") outcome = "cancelled";
  else if (
    run.status === "timed_out" ||
    classification === "timeout" ||
    classification === "timed_out"
  )
    outcome = "timed_out";
  else if (classification === "permission_fail") outcome = "asked";
  else if (run.status === "succeeded" && (result === undefined || classification === "success"))
    outcome = "succeeded";
  else outcome = "failed";
  return {
    outcome,
    sessionId,
    costUsd,
    detail,
    exitCode: run.exitCode,
    durationMs: run.durationMs,
  };
}

/**
 * Omega's sandbox tells a function under this symbol on a run command what it started: the local
 * process id, which is also the process group id (LocalSandbox starts commands as group leaders).
 * See `SANDBOX_SPAWN_OBSERVER` in @future-agi/omega-core's sandbox.js.
 */
const SPAWN_OBSERVER = Symbol.for("omega.sandbox.spawn-observer");

type RunCommand = Parameters<LocalSandbox["run"]>[0];

/** A LocalSandbox that reports the process group of each command it starts. */
class GroupReportingSandbox extends LocalSandbox {
  constructor(
    options: ConstructorParameters<typeof LocalSandbox>[0],
    private readonly onGroup: (pgid: number) => void,
  ) {
    super(options);
  }

  override run(command: RunCommand): ReturnType<LocalSandbox["run"]> {
    const observer = (spawned: { pid?: number }): void => {
      if (typeof spawned.pid === "number") this.onGroup(spawned.pid);
    };
    return super.run({ ...command, [SPAWN_OBSERVER]: observer } as RunCommand);
  }
}

export interface TirionInput {
  readonly worktree: string;
  readonly taskFile: string;
  readonly incidentId: number;
  /** The fix's one Tirion session (see `sessionIdFor`). */
  readonly sessionId: string;
  /** Aborted at shutdown: Tirion's whole process group is stopped and the run ends `cancelled`. */
  readonly signal?: AbortSignal;
  /** Told Tirion's process group as soon as it starts, so a restart can find it. */
  readonly onGroup?: (pgid: number) => void;
}

/**
 * Runs Tirion headless in the incident's worktree through Omega's CommandSubagentRunner, in a
 * LocalSandbox that inherits nothing from this process. The sandbox timeout is set explicitly (its
 * default is 30 s, and the shorter limit wins) to Tirion's own timeout plus a grace minute.
 */
export async function runTirion(options: TirionOptions, input: TirionInput): Promise<TirionRun> {
  const { sessionId } = input;
  const timeoutMs = (options.timeoutSeconds + (options.graceSeconds ?? 60)) * 1000;
  const profile = createShellSubagentProfile({
    id: "tirion-fixer",
    name: "Tirion (Night Watch Fixer)",
    runtime: "code-agent",
    command: options.command,
    args: [
      ...(options.commandArgs ?? []),
      ...tirionArgs({
        taskFile: input.taskFile,
        timeoutSeconds: options.timeoutSeconds,
        model: options.model,
        sessionId,
      }),
    ],
    env: tirionEnv(options.env),
    timeoutMs,
  });
  const sandbox = new GroupReportingSandbox(
    { mode: "local", root: input.worktree, inheritEnv: false, timeoutMs },
    (pgid) => input.onGroup?.(pgid),
  );
  const result = await new CommandSubagentRunner({ defaultTimeoutMs: timeoutMs }).run({
    task: `Night Watch fix for incident ${String(input.incidentId)}`,
    // The task is in the file; nothing is piped in (Tirion would prepend piped stdin).
    stdin: "",
    profile,
    sandbox,
    timeoutMs,
    parent: { agentId: "night-watch-fixer" },
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  return classify(result, sessionId);
}

export interface VortexStatus {
  readonly active: boolean;
  readonly detail: string;
}

/** `tirion vortex status`: whether Tirion's SonarQube checks will run. Never throws. */
export async function vortexStatus(
  exec: Exec,
  options: Pick<TirionOptions, "command" | "commandArgs" | "env">,
  cwd: string,
): Promise<VortexStatus> {
  const result = await exec(options.command, [...(options.commandArgs ?? []), "vortex", "status"], {
    cwd,
    env: tirionEnv(options.env),
    timeoutMs: 60_000,
  });
  const detail = tail((result.stdout + result.stderr).trim(), 300);
  return {
    active: result.exitCode === 0,
    detail: detail === "" ? `exit ${String(result.exitCode)}` : detail,
  };
}
