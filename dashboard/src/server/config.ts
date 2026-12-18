import { readNightRules, readPort, type NightRules } from "@night-watch/shared";

export const DEFAULT_PORT = 3003;
export const DEFAULT_DB_PATH = "data/night-watch.db";
/** Same default as the agents' NW_RUNS_DIR, where the Reporter writes `<night-id>/summary.json`. */
export const DEFAULT_RUNS_DIR = "runs";

/**
 * Hosts the server may bind. Loopback only, except `0.0.0.0` for the container, where Docker
 * publishes the port on the host's 127.0.0.1 alone (see docker-compose.yml).
 */
export const ALLOWED_HOSTS = ["127.0.0.1", "::1", "0.0.0.0"] as const;

/** The only extra origin CORS allows: a local Vite dev server. */
const DEV_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5}$/;

export interface DashboardConfig {
  readonly host: string;
  readonly port: number;
  readonly dbPath: string;
  /** The agents' run folder, read for the Reporter's summary.json. */
  readonly runsDir: string;
  /** Night time zone and cutoff (`NW_TIMEZONE`, `NW_NIGHT_CUTOFF`), the same as the agents'. */
  readonly night: NightRules;
  /** Folder with the built screen; null serves the API only. */
  readonly webDir: string | null;
  readonly devOrigin: string | null;
  readonly pollMs: number;
  readonly heartbeatMs: number;
  readonly maxClients: number;
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > 3_600_000) {
    throw new Error(`${name} must be a whole number from ${String(min)}, got "${raw}"`);
  }
  return value;
}

function optional(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name]?.trim();
  return raw === undefined || raw === "" ? null : raw;
}

export function readDashboardConfig(
  env: NodeJS.ProcessEnv,
  defaultWebDir: string | null = null,
): DashboardConfig {
  const host = optional(env, "NW_DASHBOARD_HOST") ?? "127.0.0.1";
  if (!(ALLOWED_HOSTS as readonly string[]).includes(host)) {
    throw new Error(`NW_DASHBOARD_HOST must be one of ${ALLOWED_HOSTS.join(", ")}, got "${host}"`);
  }
  const devOrigin = optional(env, "NW_DASHBOARD_DEV_ORIGIN");
  if (devOrigin !== null && !DEV_ORIGIN.test(devOrigin)) {
    throw new Error(`NW_DASHBOARD_DEV_ORIGIN must be a local http origin, got "${devOrigin}"`);
  }
  return {
    host,
    port: readPort(env, DEFAULT_PORT),
    dbPath: optional(env, "NW_DB_PATH") ?? DEFAULT_DB_PATH,
    runsDir: optional(env, "NW_RUNS_DIR") ?? DEFAULT_RUNS_DIR,
    night: readNightRules(env),
    webDir: optional(env, "NW_DASHBOARD_WEB_DIR") ?? defaultWebDir,
    devOrigin,
    pollMs: positiveInt(env, "NW_DASHBOARD_POLL_MS", 500, 50),
    heartbeatMs: positiveInt(env, "NW_DASHBOARD_HEARTBEAT_MS", 15_000, 100),
    maxClients: positiveInt(env, "NW_DASHBOARD_MAX_CLIENTS", 20, 1),
  };
}
