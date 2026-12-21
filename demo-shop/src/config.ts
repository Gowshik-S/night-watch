import {
  DEFAULT_LOG_SEGMENTS_KEPT,
  DEFAULT_LOG_SEGMENT_BYTES,
  internalTokenProblem,
  readPort,
} from "@night-watch/shared";
import { z } from "zod";
import { DEFAULT_TRUSTED_PROXIES, parseAddressList } from "./public-mode.js";
import {
  DEFAULT_TRAP_MAX_IN_FLIGHT,
  DEFAULT_TRAP_MAX_IN_FLIGHT_PER_VISITOR,
} from "./trap-proxy.js";

/** Default time requests in flight get to finish on shutdown before connections are closed. */
export const DEFAULT_CLOSE_GRACE_MS = 3000;

export interface ShopConfig {
  readonly port: number;
  readonly host: string;
  /** Port of the internal-only limits API. */
  readonly internalPort: number;
  readonly internalHost: string;
  /** Shared secret for the internal API; when missing or unsafe, the internal API stays off. */
  readonly internalToken: string | undefined;
  /** Why the token is unusable (for the start-up warning), or undefined when it is usable. */
  readonly internalTokenProblem: string | undefined;
  readonly logDir: string;
  /** A request-log segment is finished once it reaches this size. */
  readonly logMaxBytes: number;
  /** How many request-log segments to keep. */
  readonly logMaxFiles: number;
  readonly uploadMaxBytes: number;
  /** Requests a `slow_down` visitor may make per window. */
  readonly slowDownMax: number;
  readonly slowDownWindowMs: number;
  /** Uploads handled at once; more get 503. */
  readonly maxConcurrentUploads: number;
  /** Password hashes computed at once; more logins or sign-ups get 503. */
  readonly maxConcurrentHashes: number;
  /** Time a client has to send a whole request, and how long an idle connection may stay open. */
  readonly requestTimeoutMs: number;
  readonly connectionTimeoutMs: number;
  /** Phase 5: base URL of the trap app; undefined leaves a trap recorded but not routed. */
  readonly trapUrl: string | undefined;
  readonly trapTimeoutMs: number;
  readonly trapMaxBodyBytes: number;
  readonly trapMaxResponseBytes: number;
  /** Trapped requests forwarded at once, overall and per visitor; more get 503. */
  readonly trapMaxInFlight: number;
  readonly trapMaxInFlightPerVisitor: number;
  /** On shutdown, how long requests in flight may finish before their connections are closed. */
  readonly closeGraceMs: number;
  /**
   * Public mode (on a real server behind Caddy): no client header is trusted from the internet.
   * Only trusted proxies may set X-Forwarded-For; drill headers work only from private addresses.
   */
  readonly publicMode: boolean;
  /** Comma-separated addresses or CIDR ranges of the reverse proxy (public mode only). */
  readonly trustedProxies: string;
  /** Secret that keys the pseudonymous public visitor IDs; random per start when unset. */
  readonly publicIdSalt: string | undefined;
}

const intFrom = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const envSchema = z.object({
  // Loopback by default, so a shop started outside Docker isn't reachable from the network.
  // docker-compose.yml sets HOST=0.0.0.0 inside the container.
  HOST: z.string().min(1).default("127.0.0.1"),
  NW_INTERNAL_HOST: z.string().min(1).default("127.0.0.1"),
  NW_INTERNAL_PORT: intFrom(3100, 0, 65_535),
  NW_INTERNAL_TOKEN: z.string().optional(),
  NW_LOG_DIR: z.string().min(1).default("logs"),
  NW_LOG_MAX_BYTES: intFrom(DEFAULT_LOG_SEGMENT_BYTES, 1024, 1024 * 1024 * 1024),
  NW_LOG_MAX_FILES: intFrom(DEFAULT_LOG_SEGMENTS_KEPT, 1, 1000),
  NW_UPLOAD_MAX_BYTES: intFrom(5 * 1024 * 1024, 1024, 50 * 1024 * 1024),
  NW_SLOW_DOWN_MAX: intFrom(5, 1, 10_000),
  NW_SLOW_DOWN_WINDOW_MS: intFrom(10_000, 100, 3_600_000),
  NW_MAX_CONCURRENT_UPLOADS: intFrom(8, 1, 1000),
  NW_MAX_CONCURRENT_HASHES: intFrom(4, 1, 1000),
  NW_REQUEST_TIMEOUT_MS: intFrom(15_000, 1000, 600_000),
  NW_CONNECTION_TIMEOUT_MS: intFrom(30_000, 1000, 600_000),
  NW_TRAP_URL: z.url({ protocol: /^http$/ }).optional(),
  NW_TRAP_PROXY_TIMEOUT_MS: intFrom(15_000, 100, 120_000),
  NW_TRAP_PROXY_MAX_BODY_BYTES: intFrom(64 * 1024, 0, 10 * 1024 * 1024),
  NW_TRAP_PROXY_MAX_RESPONSE_BYTES: intFrom(256 * 1024, 1024, 10 * 1024 * 1024),
  NW_TRAP_PROXY_MAX_IN_FLIGHT: intFrom(DEFAULT_TRAP_MAX_IN_FLIGHT, 1, 1000),
  NW_TRAP_PROXY_MAX_IN_FLIGHT_PER_VISITOR: intFrom(DEFAULT_TRAP_MAX_IN_FLIGHT_PER_VISITOR, 1, 100),
  NW_SHUTDOWN_GRACE_MS: intFrom(DEFAULT_CLOSE_GRACE_MS, 0, 60_000),
  NW_PUBLIC_MODE: z.enum(["true", "false"]).default("false"),
  NW_TRUSTED_PROXIES: z
    .string()
    .default(DEFAULT_TRUSTED_PROXIES)
    .refine(isAddressList, "comma-separated IP addresses or CIDR ranges"),
  NW_PUBLIC_ID_SALT: z.string().min(16).max(256).optional(),
});

function isAddressList(value: string): boolean {
  try {
    parseAddressList(value);
    return true;
  } catch {
    return false;
  }
}

/** Reads the demo shop's settings from environment variables. Empty values count as unset. */
export function readConfig(env: NodeJS.ProcessEnv): ShopConfig {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const parsed = envSchema.parse(present);
  const tokenProblem = internalTokenProblem(parsed.NW_INTERNAL_TOKEN);
  return {
    port: readPort(env, 3000),
    host: parsed.HOST,
    internalPort: parsed.NW_INTERNAL_PORT,
    internalHost: parsed.NW_INTERNAL_HOST,
    internalToken: tokenProblem === undefined ? parsed.NW_INTERNAL_TOKEN?.trim() : undefined,
    internalTokenProblem: tokenProblem,
    logDir: parsed.NW_LOG_DIR,
    logMaxBytes: parsed.NW_LOG_MAX_BYTES,
    logMaxFiles: parsed.NW_LOG_MAX_FILES,
    uploadMaxBytes: parsed.NW_UPLOAD_MAX_BYTES,
    slowDownMax: parsed.NW_SLOW_DOWN_MAX,
    slowDownWindowMs: parsed.NW_SLOW_DOWN_WINDOW_MS,
    maxConcurrentUploads: parsed.NW_MAX_CONCURRENT_UPLOADS,
    maxConcurrentHashes: parsed.NW_MAX_CONCURRENT_HASHES,
    requestTimeoutMs: parsed.NW_REQUEST_TIMEOUT_MS,
    connectionTimeoutMs: parsed.NW_CONNECTION_TIMEOUT_MS,
    trapUrl: parsed.NW_TRAP_URL,
    trapTimeoutMs: parsed.NW_TRAP_PROXY_TIMEOUT_MS,
    trapMaxBodyBytes: parsed.NW_TRAP_PROXY_MAX_BODY_BYTES,
    trapMaxResponseBytes: parsed.NW_TRAP_PROXY_MAX_RESPONSE_BYTES,
    trapMaxInFlight: parsed.NW_TRAP_PROXY_MAX_IN_FLIGHT,
    trapMaxInFlightPerVisitor: parsed.NW_TRAP_PROXY_MAX_IN_FLIGHT_PER_VISITOR,
    closeGraceMs: parsed.NW_SHUTDOWN_GRACE_MS,
    publicMode: parsed.NW_PUBLIC_MODE === "true",
    trustedProxies: parsed.NW_TRUSTED_PROXIES,
    publicIdSalt: parsed.NW_PUBLIC_ID_SALT,
  };
}
