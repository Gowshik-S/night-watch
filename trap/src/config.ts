import { readPort } from "@night-watch/shared";
import { z } from "zod";

export interface TrapConfig {
  readonly port: number;
  readonly host: string;
  readonly logDir: string;
  /** Stop writing trap.jsonl once it reaches this size (later lines are counted, not kept). */
  readonly logMaxBytes: number;
  /** Every answer waits `delayMs` plus up to `jitterMs` (capped at MAX_TARPIT_MS). */
  readonly delayMs: number;
  readonly jitterMs: number;
  readonly maxBodyBytes: number;
  readonly maxConnections: number;
  readonly requestTimeoutMs: number;
}

/** No answer ever waits longer than this, whatever the settings. */
export const MAX_TARPIT_MS = 20_000;

const intFrom = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const envSchema = z.object({
  HOST: z.string().min(1).default("127.0.0.1"),
  NW_TRAP_LOG_DIR: z.string().min(1).default("trap-logs"),
  NW_TRAP_LOG_MAX_BYTES: intFrom(100 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
  NW_TRAP_DELAY_MS: intFrom(1_500, 0, MAX_TARPIT_MS),
  NW_TRAP_JITTER_MS: intFrom(1_000, 0, MAX_TARPIT_MS),
  NW_TRAP_MAX_BODY_BYTES: intFrom(16 * 1024, 0, 1024 * 1024),
  NW_TRAP_MAX_CONNECTIONS: intFrom(32, 1, 1_000),
  NW_TRAP_REQUEST_TIMEOUT_MS: intFrom(10_000, 1_000, 120_000),
});

/** Reads the trap app's settings from environment variables. Empty values count as unset. */
export function readTrapConfig(env: NodeJS.ProcessEnv): TrapConfig {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const parsed = envSchema.parse(present);
  return {
    port: readPort(env, 3001),
    host: parsed.HOST,
    logDir: parsed.NW_TRAP_LOG_DIR,
    logMaxBytes: parsed.NW_TRAP_LOG_MAX_BYTES,
    delayMs: parsed.NW_TRAP_DELAY_MS,
    jitterMs: parsed.NW_TRAP_JITTER_MS,
    maxBodyBytes: parsed.NW_TRAP_MAX_BODY_BYTES,
    maxConnections: parsed.NW_TRAP_MAX_CONNECTIONS,
    requestTimeoutMs: parsed.NW_TRAP_REQUEST_TIMEOUT_MS,
  };
}

/** How long one answer waits: the base delay plus jitter, never more than MAX_TARPIT_MS. */
export function tarpitDelay(delayMs: number, jitterMs: number, random: () => number): number {
  const jitter = Math.max(0, Math.min(1, random())) * Math.max(0, jitterMs);
  return Math.min(MAX_TARPIT_MS, Math.max(0, Math.round(delayMs + jitter)));
}
