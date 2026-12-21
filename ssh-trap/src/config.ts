import { AddressRanges, internalTokenProblem, readPort } from "@night-watch/shared";
import { z } from "zod";

/** A username and password the decoy lets in (weak on purpose, so bots "get in"). */
export interface WeakPair {
  readonly username: string;
  readonly password: string;
}

export interface SshTrapConfig {
  /** The decoy SSH listener (the cloud server maps host port 22 to it). */
  readonly sshPort: number;
  readonly sshHost: string;
  /** Sent as the server's identification string, e.g. `SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.5`. */
  readonly ident: string;
  /** The fake machine's name, in the prompt, `hostname` and the files. */
  readonly hostname: string;
  readonly keyDir: string;
  readonly stateDir: string;
  readonly logDir: string;
  readonly logMaxBytes: number;
  readonly logMaxFiles: number;
  readonly weakPairs: readonly WeakPair[];
  /** Every password or key attempt waits a random time in this range before it is answered. */
  readonly authDelayMinMs: number;
  readonly authDelayMaxMs: number;
  /** Failed attempts per connection before it is disconnected, like OpenSSH's MaxAuthTries. */
  readonly maxAuthTries: number;
  readonly maxConnections: number;
  readonly maxPerAddress: number;
  /** Time from connecting to a successful login before the connection is dropped. */
  readonly handshakeTimeoutMs: number;
  readonly sessionMaxMs: number;
  readonly idleTimeoutMs: number;
  /** Bytes a connection may send in total before it is dropped. */
  readonly maxInputBytes: number;
  readonly allowlist: AddressRanges;
  /** The internal control API (token-protected, control network only). */
  readonly controlPort: number;
  readonly controlHost: string;
  readonly token: string | undefined;
  readonly tokenProblem: string | undefined;
  /**
   * NW_PUBLIC_MODE: the decoy faces the internet, so connections from private or Docker gateway
   * addresses are warned about (see address-watch.ts).
   */
  readonly publicMode: boolean;
}

export const DEFAULT_IDENT = "SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.5";
export const DEFAULT_WEAK_PAIRS = "root:123456,root:root,admin:admin,ubuntu:ubuntu,test:test";
const IDENT_PREFIX = "SSH-2.0-";

const intFrom = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

/** Printable ASCII without spaces at either end. */
const printableText = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => {
    for (let i = 0; i < v.length; i += 1) {
      const code = v.charCodeAt(i);
      if (code < 0x20 || code > 0x7e) return false;
    }
    return true;
  }, "printable ASCII only");

const envSchema = z.object({
  NW_SSH_TRAP_PORT: intFrom(2222, 0, 65_535),
  NW_SSH_TRAP_HOST: z.string().min(1).default("127.0.0.1"),
  NW_SSH_TRAP_IDENT: printableText.default(DEFAULT_IDENT),
  NW_SSH_TRAP_HOSTNAME: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and dashes")
    .default("web-prod-01"),
  NW_SSH_TRAP_KEY_DIR: z.string().min(1).default("ssh-trap-keys"),
  NW_SSH_TRAP_STATE_DIR: z.string().min(1).default("ssh-trap-state"),
  NW_SSH_TRAP_LOG_DIR: z.string().min(1).default("ssh-trap-logs"),
  NW_SSH_TRAP_LOG_MAX_BYTES: intFrom(16 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
  NW_SSH_TRAP_LOG_MAX_FILES: intFrom(16, 1, 1000),
  NW_SSH_TRAP_WEAK_PAIRS: z.string().default(DEFAULT_WEAK_PAIRS),
  NW_SSH_TRAP_AUTH_DELAY_MIN_MS: intFrom(300, 0, 10_000),
  NW_SSH_TRAP_AUTH_DELAY_MAX_MS: intFrom(900, 0, 10_000),
  NW_SSH_TRAP_MAX_AUTH_TRIES: intFrom(6, 1, 20),
  NW_SSH_TRAP_MAX_CONNECTIONS: intFrom(64, 1, 10_000),
  NW_SSH_TRAP_MAX_PER_ADDRESS: intFrom(4, 1, 1_000),
  NW_SSH_TRAP_HANDSHAKE_TIMEOUT_MS: intFrom(30_000, 1_000, 600_000),
  NW_SSH_TRAP_SESSION_MAX_MS: intFrom(600_000, 1_000, 24 * 3_600_000),
  NW_SSH_TRAP_IDLE_TIMEOUT_MS: intFrom(180_000, 1_000, 3_600_000),
  NW_SSH_TRAP_MAX_INPUT_BYTES: intFrom(256 * 1024, 1024, 64 * 1024 * 1024),
  NW_SSH_TRAP_CONTROL_HOST: z.string().min(1).default("127.0.0.1"),
  NW_INTERNAL_TOKEN: z.string().optional(),
  NW_PUBLIC_MODE: z.enum(["true", "false"]).default("false"),
});

/**
 * Parses `user:password,user:password`. A password may hold `:` (only the first one splits), never
 * a comma. Throws on an entry without a username or password.
 */
export function parseWeakPairs(text: string): WeakPair[] {
  return text
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const at = entry.indexOf(":");
      const username = at > 0 ? entry.slice(0, at) : "";
      const password = at > 0 ? entry.slice(at + 1) : "";
      if (username === "" || password === "")
        throw new Error(`NW_SSH_TRAP_WEAK_PAIRS: "${entry}" must look like user:password`);
      return { username, password };
    });
}

/** The ident without its `SSH-2.0-` prefix, as the ssh2 server wants it. */
export function identSoftware(ident: string): string {
  return ident.startsWith(IDENT_PREFIX) ? ident.slice(IDENT_PREFIX.length) : ident;
}

/** Reads the ssh-trap's settings from environment variables. Empty values count as unset. */
export function readSshTrapConfig(env: NodeJS.ProcessEnv): SshTrapConfig {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const parsed = envSchema.parse(present);
  if (parsed.NW_SSH_TRAP_AUTH_DELAY_MAX_MS < parsed.NW_SSH_TRAP_AUTH_DELAY_MIN_MS)
    throw new Error("NW_SSH_TRAP_AUTH_DELAY_MAX_MS must be at least NW_SSH_TRAP_AUTH_DELAY_MIN_MS");
  const tokenProblem = internalTokenProblem(parsed.NW_INTERNAL_TOKEN);
  return {
    sshPort: parsed.NW_SSH_TRAP_PORT,
    sshHost: parsed.NW_SSH_TRAP_HOST,
    ident: parsed.NW_SSH_TRAP_IDENT,
    hostname: parsed.NW_SSH_TRAP_HOSTNAME,
    keyDir: parsed.NW_SSH_TRAP_KEY_DIR,
    stateDir: parsed.NW_SSH_TRAP_STATE_DIR,
    logDir: parsed.NW_SSH_TRAP_LOG_DIR,
    logMaxBytes: parsed.NW_SSH_TRAP_LOG_MAX_BYTES,
    logMaxFiles: parsed.NW_SSH_TRAP_LOG_MAX_FILES,
    weakPairs: parseWeakPairs(parsed.NW_SSH_TRAP_WEAK_PAIRS),
    authDelayMinMs: parsed.NW_SSH_TRAP_AUTH_DELAY_MIN_MS,
    authDelayMaxMs: parsed.NW_SSH_TRAP_AUTH_DELAY_MAX_MS,
    maxAuthTries: parsed.NW_SSH_TRAP_MAX_AUTH_TRIES,
    maxConnections: parsed.NW_SSH_TRAP_MAX_CONNECTIONS,
    maxPerAddress: parsed.NW_SSH_TRAP_MAX_PER_ADDRESS,
    handshakeTimeoutMs: parsed.NW_SSH_TRAP_HANDSHAKE_TIMEOUT_MS,
    sessionMaxMs: parsed.NW_SSH_TRAP_SESSION_MAX_MS,
    idleTimeoutMs: parsed.NW_SSH_TRAP_IDLE_TIMEOUT_MS,
    maxInputBytes: parsed.NW_SSH_TRAP_MAX_INPUT_BYTES,
    allowlist: AddressRanges.sshAllowlist(env),
    controlPort: readPort(env, 3200),
    controlHost: parsed.NW_SSH_TRAP_CONTROL_HOST,
    token: tokenProblem === undefined ? parsed.NW_INTERNAL_TOKEN?.trim() : undefined,
    tokenProblem,
    publicMode: parsed.NW_PUBLIC_MODE === "true",
  };
}
