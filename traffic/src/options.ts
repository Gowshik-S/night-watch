import { isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  TRAFFIC_DEFAULT_MAX_RPS,
  TRAFFIC_HARD_MAX_RPS,
  TRAFFIC_PATTERNS,
  TRUTH_PATTERNS,
  isSshDrillPattern,
  type SshDrillPattern,
  type TrafficPattern,
} from "@night-watch/shared";
import { z } from "zod";
import { DEFAULT_SSH_TARGET, parseSshTarget, type SshTarget } from "./ssh-drill.js";
import { DEFAULT_TRUTH_DIR } from "./truth.js";

export const DEFAULT_MAX_RPS = TRAFFIC_DEFAULT_MAX_RPS;
export const HARD_MAX_RPS = TRAFFIC_HARD_MAX_RPS;
/** The demo shop as Docker Compose publishes it (`NW_SHOP_HOST_PORT`, default 8080). */
export const DEFAULT_TARGET = "http://127.0.0.1:8080";
export const MAX_REQUESTS_LIMIT = 10_000_000;

export const USAGE = `Usage: night-watch-traffic [options]

  --target <url>          Demo shop URL (default ${DEFAULT_TARGET})
  --pattern <name>        ${TRAFFIC_PATTERNS.join(" | ")}
                          or an SSH drill against the decoy SSH server: ssh-guessing | ssh-intruder
  --ssh-target <ip:port>  Decoy SSH server for the SSH drills (default ${DEFAULT_SSH_TARGET});
                          loopback or private addresses only
  --schedule              Run a random sequence of patterns with gaps instead of one pattern
  --intensity <1-10>      How strong each wave is (default 3)
  --duration <seconds>    Wave length, or total length with --schedule (default 60)
  --seed <int>            Seed for deterministic randomness (default: random)
  --max-rps <n>           Global cap on requests per second (default ${String(DEFAULT_MAX_RPS)}, max ${String(HARD_MAX_RPS)})
  --max-requests <n>      Cap on total requests for the run (default: the planned total plus headroom)
  --strict                Refuse to start when --max-requests is below the planned total
  --concurrency <n>       Requests in flight at once (default 10)
  --truth-dir <path>      Where traffic-truth.jsonl goes (default $NW_TRUTH_DIR or ./${DEFAULT_TRUTH_DIR});
                          never inside the request-log folder ($NW_LOG_DIR)
  --allow-remote          Allow a target that isn't on this machine (never point this at a real site)
  --help                  Show this help

The target must resolve only to loopback addresses (127.0.0.0/8 or ::1); the one exception is the
Docker Compose service name demo-shop. The resolved address is pinned for the whole run.
Ctrl-C (SIGINT) or SIGTERM stops the run at once: requests in flight are aborted, and the current
wave's "ended" line is still written to the truth file.
`;

export interface TrafficOptions {
  readonly target: URL;
  /** Undefined with `--schedule` or an SSH drill. */
  readonly pattern: TrafficPattern | undefined;
  /** Set for `--pattern ssh-guessing` or `ssh-intruder`: a drill against the decoy SSH server. */
  readonly sshDrill: SshDrillPattern | undefined;
  readonly sshTarget: SshTarget;
  readonly schedule: boolean;
  readonly intensity: number;
  readonly durationMs: number;
  readonly seed: number;
  readonly maxRps: number;
  /** The explicit `--max-requests`, or undefined to size the budget from the plan. */
  readonly maxRequests: number | undefined;
  /** Refuse to start when an explicit budget is below the plan. */
  readonly strict: boolean;
  readonly concurrency: number;
  readonly truthDir: string;
  readonly allowRemote: boolean;
}

const intArg = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const rawSchema = z
  .strictObject({
    target: z.url({ protocol: /^https?$/ }).default(DEFAULT_TARGET),
    pattern: z.enum(TRUTH_PATTERNS).optional(),
    "ssh-target": z.string().default(DEFAULT_SSH_TARGET),
    schedule: z.boolean().default(false),
    intensity: intArg(1, 10).default(3),
    duration: intArg(1, 24 * 60 * 60).default(60),
    seed: intArg(0, 2 ** 32 - 1).optional(),
    "max-rps": intArg(1, HARD_MAX_RPS).default(DEFAULT_MAX_RPS),
    "max-requests": intArg(1, MAX_REQUESTS_LIMIT).optional(),
    strict: z.boolean().default(false),
    concurrency: intArg(1, 200).default(10),
    "truth-dir": z.string().min(1).optional(),
    "allow-remote": z.boolean().default(false),
  })
  .refine((value) => value.schedule !== (value.pattern !== undefined), {
    message: "pass exactly one of --pattern or --schedule",
  });

/** True when `child` is `parent` or inside it. */
export function isInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

export type ParseResult =
  | { readonly kind: "run"; readonly options: TrafficOptions }
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string };

/** Parses and validates CLI arguments. The target is checked separately (see `resolveTarget`). */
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
        strict: { type: "boolean" },
        concurrency: { type: "string" },
        "truth-dir": { type: "string" },
        "allow-remote": { type: "boolean" },
        "ssh-target": { type: "string" },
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
  const truthDir = raw["truth-dir"] ?? envValue(env, "NW_TRUTH_DIR") ?? DEFAULT_TRUTH_DIR;
  const logDir = envValue(env, "NW_LOG_DIR") ?? "logs";
  if (isInside(truthDir, logDir)) {
    return {
      kind: "error",
      message: `the truth folder ${truthDir} is inside the request-log folder ${logDir}; the agents read that folder, so keep the truth elsewhere`,
    };
  }
  const sshTarget = parseSshTarget(raw["ssh-target"]);
  if ("error" in sshTarget) return { kind: "error", message: sshTarget.error };
  const drill =
    raw.pattern !== undefined && isSshDrillPattern(raw.pattern) ? raw.pattern : undefined;
  return {
    kind: "run",
    options: {
      target: new URL(raw.target),
      pattern: drill === undefined ? (raw.pattern as TrafficPattern | undefined) : undefined,
      sshDrill: drill,
      sshTarget,
      schedule: raw.schedule,
      intensity: raw.intensity,
      durationMs: raw.duration * 1000,
      seed: raw.seed ?? randomSeed(),
      maxRps: raw["max-rps"],
      maxRequests: raw["max-requests"],
      strict: raw.strict,
      concurrency: raw.concurrency,
      truthDir,
      allowRemote: raw["allow-remote"],
    },
  };
}
