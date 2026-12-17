import { readPort } from "@night-watch/shared";
import { z } from "zod";

export interface ShopConfig {
  readonly port: number;
  readonly host: string;
  /** Port of the internal-only limits API. */
  readonly internalPort: number;
  readonly internalHost: string;
  /** Shared secret for the internal API; when missing, the internal API stays off. */
  readonly internalToken: string | undefined;
  readonly logDir: string;
  /** The request log rotates when it reaches this size. */
  readonly logMaxBytes: number;
  /** How many rotated request logs to keep. */
  readonly logMaxFiles: number;
  readonly uploadMaxBytes: number;
  /** Requests a `slow_down` visitor may make per window. */
  readonly slowDownMax: number;
  readonly slowDownWindowMs: number;
}

/** Shortest internal token accepted; anything shorter is treated as missing. */
export const MIN_TOKEN_LENGTH = 16;

const intFrom = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const envSchema = z.object({
  HOST: z.string().min(1).default("0.0.0.0"),
  NW_INTERNAL_HOST: z.string().min(1).default("127.0.0.1"),
  NW_INTERNAL_PORT: intFrom(3100, 0, 65_535),
  NW_INTERNAL_TOKEN: z.string().optional(),
  NW_LOG_DIR: z.string().min(1).default("logs"),
  NW_LOG_MAX_BYTES: intFrom(10 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
  NW_LOG_MAX_FILES: intFrom(5, 1, 100),
  NW_UPLOAD_MAX_BYTES: intFrom(5 * 1024 * 1024, 1024, 50 * 1024 * 1024),
  NW_SLOW_DOWN_MAX: intFrom(5, 1, 10_000),
  NW_SLOW_DOWN_WINDOW_MS: intFrom(10_000, 100, 3_600_000),
});

/** Reads the demo shop's settings from environment variables. Empty values count as unset. */
export function readConfig(env: NodeJS.ProcessEnv): ShopConfig {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const parsed = envSchema.parse(present);
  const token = parsed.NW_INTERNAL_TOKEN?.trim();
  return {
    port: readPort(env, 3000),
    host: parsed.HOST,
    internalPort: parsed.NW_INTERNAL_PORT,
    internalHost: parsed.NW_INTERNAL_HOST,
    internalToken: token !== undefined && token.length >= MIN_TOKEN_LENGTH ? token : undefined,
    logDir: parsed.NW_LOG_DIR,
    logMaxBytes: parsed.NW_LOG_MAX_BYTES,
    logMaxFiles: parsed.NW_LOG_MAX_FILES,
    uploadMaxBytes: parsed.NW_UPLOAD_MAX_BYTES,
    slowDownMax: parsed.NW_SLOW_DOWN_MAX,
    slowDownWindowMs: parsed.NW_SLOW_DOWN_WINDOW_MS,
  };
}
