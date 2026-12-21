import { runIfMain } from "@night-watch/shared";
import { USAGE, parseOptions } from "./options.js";
import { decideBudget, newRunId, prepareRun, runTraffic, waveId } from "./run.js";
import { createRng, deriveSeed } from "./rng.js";
import { runSshDrill, type DrillOptions } from "./ssh-drill.js";
import { appendTruth } from "./truth.js";
import type { TrafficOptions } from "./options.js";
import type { FetchLike, WaveResult } from "./runner.js";
import { createPinnedFetch, resolveTarget, type LookupAll } from "./target.js";

export interface CliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/** Test hooks: a DNS lookup and a fetch to use instead of the real ones. */
export interface CliDeps {
  readonly lookup?: LookupAll;
  readonly fetch?: FetchLike;
  /** Pause between commands the SSH intruder types (tests shorten it). */
  readonly typeDelayMs?: number;
}

/** Runs one SSH drill against the decoy SSH server and records it in the truth file. */
export async function runDrill(
  options: TrafficOptions,
  io: CliIo,
  deps: CliDeps = {},
): Promise<number> {
  const pattern = options.sshDrill;
  if (pattern === undefined) return 2;
  const runId = newRunId();
  const drill: DrillOptions = {
    target: options.sshTarget,
    intensity: options.intensity,
    rng: createRng(deriveSeed(options.seed, pattern)),
    runId,
    waveId: waveId(runId, 0, pattern),
    ...(deps.typeDelayMs === undefined ? {} : { typeDelayMs: deps.typeDelayMs }),
  };
  io.out(
    `traffic: ${pattern} -> ssh ${options.sshTarget.host}:${String(options.sshTarget.port)}, run ${runId}`,
  );
  const result = await runSshDrill(pattern, drill, (line) => {
    appendTruth(options.truthDir, line);
  });
  appendTruth(options.truthDir, result.truth);
  io.out(
    `${result.truth.wave_id}: ${String(result.attempts)} login attempts, ${String(result.failed)} failed connections${result.loggedIn ? ", logged in" : ""}`,
  );
  return 0;
}

const consoleIo: CliIo = {
  out: (line) => {
    process.stdout.write(`${line}\n`);
  },
  err: (line) => {
    process.stderr.write(`${line}\n`);
  },
};

export function describeWave(result: WaveResult): string {
  const statuses = Object.entries(result.statuses)
    .map(([status, count]) => `${status}x${String(count)}`)
    .join(" ");
  const cut = result.cut > 0 ? `, cut ${String(result.cut)}` : "";
  return `${result.truth.wave_id}: sent ${String(result.sent)}, failed ${String(result.failed)}${cut}, ${result.stopped}${statuses === "" ? "" : ` [${statuses}]`}`;
}

/**
 * Runs the CLI. The target is resolved and pinned first, and the whole run is planned so the
 * request budget fits it. SIGINT or SIGTERM stops the run at once, aborting requests in flight.
 * Returns the exit code.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  io: CliIo = consoleIo,
  signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"],
  deps: CliDeps = {},
): Promise<number> {
  const parsed = parseOptions(argv, env);
  if (parsed.kind === "help") {
    io.out(USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    io.err(`error: ${parsed.message}\n\n${USAGE}`);
    return 2;
  }
  const { options } = parsed;
  if (options.sshDrill !== undefined) return runDrill(options, io, deps);
  const resolved = await resolveTarget(options.target, options.allowRemote, deps.lookup);
  if (resolved.kind === "error") {
    io.err(`error: ${resolved.message}`);
    return 2;
  }
  const prepared = prepareRun(options);
  const budget = decideBudget(prepared.plannedRequests, options.maxRequests, options.strict);
  if (budget.warning !== undefined) io.err(`warning: ${budget.warning}`);
  if (budget.refuse) {
    io.err("error: refusing to start because of --strict");
    return 2;
  }

  const pinned = createPinnedFetch(resolved.target, options.concurrency);
  const stop = new AbortController();
  const onSignal = (): void => {
    io.err("stopping: aborting requests in flight...");
    stop.abort();
  };
  for (const signal of signals) process.once(signal, onSignal);
  try {
    io.out(
      `traffic: ${options.pattern ?? "schedule"} -> ${options.target.origin} (pinned to ${resolved.target.address}), run ${prepared.runId}, seed ${String(options.seed)}, max ${String(options.maxRps)} req/s, ${String(budget.planned)} requests planned, budget ${String(budget.budget)}`,
    );
    const results = await runTraffic(options, {
      prepared,
      budget: budget.budget,
      fetch: deps.fetch ?? pinned.fetch,
      signal: stop.signal,
      onWave: (result) => {
        io.out(describeWave(result));
      },
    });
    io.out(`done: ${String(results.length)} wave(s)`);
    return 0;
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
    pinned.close();
  }
}

await runIfMain(import.meta.url, async () => {
  process.exitCode = await main();
});
