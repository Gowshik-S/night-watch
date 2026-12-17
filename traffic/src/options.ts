import { parseArgs } from "node:util";
import { TRAFFIC_PATTERNS } from "@night-watch/shared";
import { z } from "zod";

export const DEFAULT_MAX_RPS = 20;
export const HARD_MAX_RPS = 500;
export const DEFAULT_MAX_REQUESTS = 5_000;

export const USAGE = `Usage: night-watch-traffic [options]

  --target <url>          Demo shop URL (default http://127.0.0.1:3000)
  --pattern <name>        ${TRAFFIC_PATTERNS.join(" | ")}
  --schedule              Run a random sequence of patterns with gaps instead of one pattern
  --intensity <1-10>      How strong each wave is (default 3)
  --duration <seconds>    Wave length, or total length with --schedule (default 60)
  --seed <int>            Seed for deterministic randomness (default: random)
  --max-rps <n>           Global cap on requests per second (default ${String(DEFAULT_MAX_RPS)}, max ${String(HARD_MAX_RPS)})
  --max-requests <n>      Cap on total requests for the run (default ${String(DEFAULT_MAX_REQUESTS)})
  --concurrency <n>       Requests in flight at once (default 10)
  --log-dir <path>        Where traffic-truth.jsonl goes (default $NW_LOG_DIR or ./logs)
  --allow-remote          Allow a target that isn't localhost (never point this at a real site)
  --help                  Show this help
`;

export interface TrafficOptions {
  readonly target: URL;
  /** Undefined with `--schedule`. */
  readonly pattern: (typeof TRAFFIC_PATTERNS)[number] | undefined;
  readonly schedule: boolean;
  readonly intensity: number;
  readonly durationMs: number;
  readonly seed: number;
  readonly maxRps: number;
  readonly maxRequests: number;
  readonly concurrency: number;
  readonly logDir: string;
}

const intArg = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const rawSchema = z
  .strictObject({
    target: z.url({ protocol: /^https?$/ }).default("http://127.0.0.1:3000"),
    pattern: z.enum(TRAFFIC_PATTERNS).optional(),
    schedule: z.boolean().default(false),
    intensity: intArg(1, 10).default(3),
    duration: intArg(1, 24 * 60 * 60).default(60),
    seed: intArg(0, 2 ** 32 - 1).optional(),
    "max-rps": intArg(1, HARD_MAX_RPS).default(DEFAULT_MAX_RPS),
    "max-requests": intArg(1, 10_000_000).default(DEFAULT_MAX_REQUESTS),
    concurrency: intArg(1, 200).default(10),
    "log-dir": z.string().min(1).optional(),
    "allow-remote": z.boolean().default(false),
  })
  .refine((value) => value.schedule !== (value.pattern !== undefined), {
    message: "pass exactly one of --pattern or --schedule",
  });

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);

/** Local targets: loopback, or a single-label name such as a Docker Compose service (`demo-shop`). */
export function isLocalTarget(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (LOCAL_HOSTS.has(host) || host.endsWith(".localhost")) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return /^[a-z0-9-]+$/.test(host) && !/^\d+$/.test(host);
}

export type ParseResult =
  | { readonly kind: "run"; readonly options: TrafficOptions }
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string };

/** Parses and validates CLI arguments, enforcing the safety rules. */
export function parseOptions(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  randomSeed: () => number = () => Math.floor(Math.random() * 2 ** 32),
): ParseResult {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        target: { type: "string" },
        pattern: { type: "string" },
        schedule: { type: "boolean" },
        intensity: { type: "string" },
        duration: { type: "string" },
        seed: { type: "string" },
        "max-rps": { type: "string" },
        "max-requests": { type: "string" },
        concurrency: { type: "string" },
        "log-dir": { type: "string" },
        "allow-remote": { type: "boolean" },
        help: { type: "boolean" },
      },
    }).values;
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
  const { help, ...rest } = values;
  if (help === true) return { kind: "help" };

  const parsed = rawSchema.safeParse(rest);
  if (!parsed.success) return { kind: "error", message: z.prettifyError(parsed.error) };
  const raw = parsed.data;
  const target = new URL(raw.target);
  if (!raw["allow-remote"] && !isLocalTarget(target)) {
    return {
      kind: "error",
      message: `refusing non-local target ${target.host} (pass --allow-remote to override)`,
    };
  }
  const envLogDir = env.NW_LOG_DIR?.trim();
  return {
    kind: "run",
    options: {
      target,
      pattern: raw.pattern,
      schedule: raw.schedule,
      intensity: raw.intensity,
      durationMs: raw.duration * 1000,
      seed: raw.seed ?? randomSeed(),
      maxRps: raw["max-rps"],
      maxRequests: raw["max-requests"],
      concurrency: raw.concurrency,
      logDir: raw["log-dir"] ?? (envLogDir === undefined || envLogDir === "" ? "logs" : envLogDir),
    },
  };
}
