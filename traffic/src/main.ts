import { runIfMain } from "@night-watch/shared";
import { USAGE, parseOptions } from "./options.js";
import { runTraffic } from "./run.js";
import type { WaveResult } from "./runner.js";

export interface CliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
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
  return `${result.truth.wave_id}: sent ${String(result.sent)}, failed ${String(result.failed)}, ${result.stopped}${statuses === "" ? "" : ` [${statuses}]`}`;
}

/** Runs the CLI; SIGINT or SIGTERM stops it cleanly after in-flight requests. Returns the exit code. */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  io: CliIo = consoleIo,
  signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"],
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
  const stop = new AbortController();
  const onSignal = (): void => {
    io.err("stopping...");
    stop.abort();
  };
  for (const signal of signals) process.once(signal, onSignal);
  try {
    io.out(
      `traffic: ${options.pattern ?? "schedule"} -> ${options.target.origin}, seed ${String(options.seed)}, max ${String(options.maxRps)} req/s`,
    );
    const results = await runTraffic(options, {
      signal: stop.signal,
      onWave: (result) => {
        io.out(describeWave(result));
      },
    });
    io.out(`done: ${String(results.length)} wave(s)`);
    return 0;
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
  }
}

await runIfMain(import.meta.url, async () => {
  process.exitCode = await main();
});
