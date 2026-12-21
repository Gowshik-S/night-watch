import { join, resolve } from "node:path";
import { z } from "zod";

export const DEFAULT_FIXER_MODEL = "claude-opus-5-5";
/** A Tirion model name: no spaces or shell-looking characters (it is passed as one argument). */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;
/** A git remote or branch name we are willing to pass to git. */
const REF_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** Each test's and hook's limit in the Judge's tests check (NW_JUDGE_TEST_TIMEOUT_MS). */
export const DEFAULT_TEST_TIMEOUT_MS = 60_000;

const intFrom = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const boolFrom = (fallback: boolean) =>
  z
    .enum(["true", "false", "1", "0", "yes", "no"])
    .default(fallback ? "true" : "false")
    .transform((v) => v === "true" || v === "1" || v === "yes");

const envSchema = z.object({
  NW_FIXER_ENABLED: boolFrom(false),
  NW_FIXER_MODEL: z.string().regex(MODEL_NAME).default(DEFAULT_FIXER_MODEL),
  NW_FIXER_TIMEOUT_SECONDS: intFrom(900, 30, 4 * 3600),
  NW_FIXER_MAX_RUNS: intFrom(4, 0, 100),
  NW_FIXER_RETRIES: intFrom(1, 0, 3),
  NW_FIXER_REQUIRE_VORTEX: boolFrom(true),
  NW_GITHUB_REPO: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    .optional(),
  NW_GIT_REMOTE: z.string().regex(REF_NAME).default("origin"),
  NW_PR_BASE: z.string().regex(REF_NAME).default("main"),
  NW_REPO_DIR: z.string().min(1).optional(),
  NW_FIXES_DIR: z.string().min(1).optional(),
  // CI's gate job (.github/workflows/ci.yml): it fails when SonarQube Cloud's quality gate fails.
  NW_SONAR_CHECK: z.string().min(1).default("SonarQube quality gate"),
  NW_JUDGE_GATE_WAIT_SECONDS: intFrom(1800, 0, 6 * 3600),
  NW_JUDGE_GATE_POLL_SECONDS: intFrom(30, 1, 600),
  NW_JUDGE_CHECK_TIMEOUT_SECONDS: intFrom(900, 10, 4 * 3600),
  NW_JUDGE_TEST_TIMEOUT_MS: intFrom(DEFAULT_TEST_TIMEOUT_MS, 1000, 3600 * 1000),
});

export interface FixerConfig {
  readonly enabled: boolean;
  /** Tirion's Build base model (`--build-base-model`). */
  readonly model: string;
  readonly timeoutSeconds: number;
  /** Most Tirion runs in any 24 hours (one night), across all incidents. */
  readonly maxRunsPerNight: number;
  /** Extra Tirion runs per incident after a failed check; an incident gets at most 1 + retries. */
  readonly retries: number;
  /** Skip the Tirion run (recorded) when `tirion vortex status` fails, so no money is spent. */
  readonly requireVortex: boolean;
  /** `owner/name` for every `gh` call; derived from the remote's URL when absent. */
  readonly githubRepo?: string;
  readonly gitRemote: string;
  readonly prBase: string;
  /** The repository the fixes branch from. */
  readonly repoDir: string;
  /** Where the per-incident worktrees live (`<fixesDir>/<instance>-<incident-id>`). */
  readonly fixesDir: string;
  /** The PR check that carries the SonarQube quality gate. */
  readonly sonarCheck: string;
  readonly gateWaitSeconds: number;
  readonly gatePollSeconds: number;
  readonly checkTimeoutSeconds: number;
  /** Each test's and hook's limit in the Judge's tests check. */
  readonly testTimeoutMs: number;
}

/** The night's window for the run cap. */
export const NIGHT_MS = 24 * 3600 * 1000;

/** Reads the Fixer's settings. Empty values count as unset; paths resolve from `cwd`. */
export function readFixerConfig(env: NodeJS.ProcessEnv, cwd = process.cwd()): FixerConfig {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const parsed = envSchema.parse(present);
  const repoDir = resolve(cwd, parsed.NW_REPO_DIR ?? ".");
  return {
    enabled: parsed.NW_FIXER_ENABLED,
    model: parsed.NW_FIXER_MODEL,
    timeoutSeconds: parsed.NW_FIXER_TIMEOUT_SECONDS,
    maxRunsPerNight: parsed.NW_FIXER_MAX_RUNS,
    retries: parsed.NW_FIXER_RETRIES,
    requireVortex: parsed.NW_FIXER_REQUIRE_VORTEX,
    ...(parsed.NW_GITHUB_REPO === undefined ? {} : { githubRepo: parsed.NW_GITHUB_REPO }),
    gitRemote: parsed.NW_GIT_REMOTE,
    prBase: parsed.NW_PR_BASE,
    repoDir,
    fixesDir: resolve(cwd, parsed.NW_FIXES_DIR ?? join(repoDir, "..", "night-watch-fixes")),
    sonarCheck: parsed.NW_SONAR_CHECK,
    gateWaitSeconds: parsed.NW_JUDGE_GATE_WAIT_SECONDS,
    gatePollSeconds: parsed.NW_JUDGE_GATE_POLL_SECONDS,
    checkTimeoutSeconds: parsed.NW_JUDGE_CHECK_TIMEOUT_SECONDS,
    testTimeoutMs: parsed.NW_JUDGE_TEST_TIMEOUT_MS,
  };
}

/**
 * The branch for an incident: one per incident and database (`instance` is the database's id), so
 * another database's incident 1 never reuses this one's branch.
 */
export function branchFor(instance: string, incidentId: number): string {
  return `fix/nw-${instance}-incident-${String(incidentId)}`;
}

export function worktreeFor(
  config: Pick<FixerConfig, "fixesDir">,
  instance: string,
  incidentId: number,
): string {
  return join(config.fixesDir, `${instance}-${String(incidentId)}`);
}

/** The fix's Tirion session, derived from its branch: one per incident and database. */
export function sessionIdFor(branch: string): string {
  return branch.replace(/^fix\//, "").replaceAll(/[^A-Za-z0-9-]+/g, "-");
}

/**
 * `owner/name` of a GitHub remote URL (`git@github.com:o/n.git`, `https://github.com/o/n`,
 * `ssh://git@github.com/o/n.git`), or undefined for anything else. Pure.
 */
export function githubRepoFromUrl(url: string): string | undefined {
  const match =
    /^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return match === null ? undefined : `${match[1] ?? ""}/${match[2] ?? ""}`;
}
