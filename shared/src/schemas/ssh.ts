import { z } from "zod";
import { identifierSchema, isoTimestampSchema } from "./common.js";
import { BOOT_ID_PATTERN, MAX_SEGMENT_NUMBER, bootIdSchema } from "./request-log.js";

/**
 * The SSH watch (docs/12-phase-ssh-watch.md): the decoy SSH server's log lines, its log segment
 * names, and its internal control API. The agents read only these shapes.
 */

/** Longest username, client ident and command kept in a log line (they are attacker-typed). */
export const SSH_MAX_USERNAME = 64;
export const SSH_MAX_IDENT = 120;
export const SSH_MAX_COMMAND = 200;

/** The ssh-trap log is segments that are never renamed: `ssh-<boot_id>-<n>.jsonl`. */
export const SSH_SEGMENT_PATTERN = /^ssh-([0-9a-f]{16})-(\d{8})\.jsonl$/;

export interface SshSegmentName {
  readonly name: string;
  readonly bootId: string;
  readonly n: number;
}

export function sshSegmentName(bootId: string, n: number): string {
  if (!BOOT_ID_PATTERN.test(bootId)) throw new Error("sshSegmentName: bad boot_id");
  if (!Number.isInteger(n) || n < 0 || n > MAX_SEGMENT_NUMBER)
    throw new Error("sshSegmentName: bad segment number");
  return `ssh-${bootId}-${String(n).padStart(8, "0")}.jsonl`;
}

export function parseSshSegmentName(name: string): SshSegmentName | undefined {
  const match = SSH_SEGMENT_PATTERN.exec(name);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { name, bootId: match[1], n: Number(match[2]) };
}

/** ssh-trap segment names in write order (by `n`, then by name). */
export function sortSshSegments(names: readonly string[]): SshSegmentName[] {
  return names
    .map(parseSshSegmentName)
    .filter((s): s is SshSegmentName => s !== undefined)
    .sort((a, b) => a.n - b.n || a.name.localeCompare(b.name));
}

/** Why the decoy turned a connection away before the SSH handshake. */
export const SSH_REFUSAL_REASONS = ["blocked", "lockdown", "too_many", "per_address"] as const;
export type SshRefusalReason = (typeof SSH_REFUSAL_REASONS)[number];

export const SSH_AUTH_METHODS = ["password", "publickey", "keyboard-interactive", "other"] as const;

/** Why a session ended. */
export const SSH_END_REASONS = [
  "client_closed",
  "logout",
  "auth_failures",
  "handshake_timeout",
  "idle_timeout",
  "max_duration",
  "input_limit",
  "kicked",
  "shutdown",
  "error",
] as const;
export type SshEndReason = (typeof SSH_END_REASONS)[number];

const lineBase = {
  ts: isoTimestampSchema,
  /** Which ssh-trap process wrote the line. `(boot_id, seq)` is unique. */
  boot_id: bootIdSchema,
  seq: z.int().nonnegative(),
  /** The connection, random per connection. */
  session: identifierSchema,
  /** The client's IP address (IPv4-mapped IPv6 already turned into IPv4). */
  address: identifierSchema,
  port: z.int().min(0).max(65_535),
  /** Set when the address is on NW_SSH_ALLOWLIST: never an attacker, never blocked. */
  allowlisted: z.literal(true).optional(),
};

/** The client's identification string (`SSH-2.0-...`), printable and cut short; null before it arrives. */
const identField = z.string().max(SSH_MAX_IDENT).nullable();

export const sshLogLineSchema = z.discriminatedUnion("event", [
  z.strictObject({ ...lineBase, event: z.literal("connect") }),
  z.strictObject({
    ...lineBase,
    event: z.literal("refused"),
    reason: z.enum(SSH_REFUSAL_REASONS),
  }),
  z.strictObject({
    ...lineBase,
    event: z.literal("auth_attempt"),
    ident: identField,
    method: z.enum(SSH_AUTH_METHODS),
    username: z.string().max(SSH_MAX_USERNAME),
    /** Password attempts only: the length and a short salted hash, never the password itself. */
    password_length: z.int().nonnegative().optional(),
    password_hash: z
      .string()
      .regex(/^[0-9a-f]{12}$/)
      .optional(),
    success: z.boolean(),
  }),
  z.strictObject({
    ...lineBase,
    event: z.literal("auth_success"),
    ident: identField,
    username: z.string().max(SSH_MAX_USERNAME),
  }),
  z.strictObject({
    ...lineBase,
    event: z.literal("command"),
    /** `shell` for a line typed at the prompt, `exec` for `ssh host <command>`. */
    via: z.enum(["shell", "exec"]),
    command: z.string().max(SSH_MAX_COMMAND),
  }),
  z.strictObject({
    ...lineBase,
    event: z.literal("session_end"),
    ident: identField,
    reason: z.enum(SSH_END_REASONS),
    duration_ms: z.int().nonnegative(),
    auth_attempts: z.int().nonnegative(),
    authenticated: z.boolean(),
    commands: z.int().nonnegative(),
    bytes_in: z.int().nonnegative(),
  }),
  /**
   * Public mode only: a connection came from a private address (`gateway: true` when it is the
   * container's Docker gateway), so Docker may be hiding internet clients' real addresses and the
   * allowlist would ignore every attacker. At most one per address per hour.
   */
  z.strictObject({
    ...lineBase,
    event: z.literal("address_warning"),
    gateway: z.boolean(),
  }),
]);

export type SshLogLine = z.infer<typeof sshLogLineSchema>;
export type SshLogEvent = SshLogLine["event"];

// ---- The internal control API (token-protected, control network only) ----

/** Body of `PUT /internal/ssh/blocks/:address`. A block also ends the address's open sessions. */
export const sshBlockRequestSchema = z.strictObject({
  action_id: identifierSchema,
  expires_at: isoTimestampSchema,
});
export type SshBlockRequest = z.infer<typeof sshBlockRequestSchema>;

/** Body of `PUT /internal/ssh/lockdown`: the decoy refuses every new connection until it expires. */
export const sshLockdownRequestSchema = sshBlockRequestSchema;
export type SshLockdownRequest = SshBlockRequest;

export const SSH_ACTION_KINDS = ["ssh_block", "ssh_lockdown"] as const;
export type SshActionKind = (typeof SSH_ACTION_KINDS)[number];

/** A block or lockdown the ssh-trap holds; a lockdown's address is `*`. */
export const sshRestrictionSchema = z.strictObject({
  kind: z.enum(SSH_ACTION_KINDS),
  address: z.string().min(1).max(64),
  action_id: identifierSchema,
  created_at: isoTimestampSchema,
  expires_at: isoTimestampSchema,
});
export type SshRestriction = z.infer<typeof sshRestrictionSchema>;

/** Same states as the demo shop's limits: see ACTION_STATES in limits.ts. */
export const SSH_ACTION_STATES = ["active", "expired", "removed", "replaced", "unknown"] as const;
export type SshActionState = (typeof SSH_ACTION_STATES)[number];

/** `GET /internal/ssh/actions/:actionId`, and the body of a successful `PUT`. */
export const sshActionResponseSchema = z.strictObject({
  boot_id: bootIdSchema,
  action_id: identifierSchema,
  state: z.enum(SSH_ACTION_STATES),
  /** True only on the `PUT` that created the block or lockdown. */
  applied: z.boolean(),
  /** Sessions the call ended (a new block ends the address's open sessions). */
  kicked: z.int().nonnegative(),
  restriction: sshRestrictionSchema.nullable(),
});
export type SshActionResponse = z.infer<typeof sshActionResponseSchema>;

/** `GET /internal/ssh/blocks`: what the ssh-trap holds now, and which process holds it. */
export const sshStateResponseSchema = z.strictObject({
  boot_id: bootIdSchema,
  blocks: z.array(sshRestrictionSchema),
  lockdown: sshRestrictionSchema.nullable(),
});
export type SshStateResponse = z.infer<typeof sshStateResponseSchema>;

/** `POST /internal/ssh/kick/:address`. */
export const sshKickResponseSchema = z.strictObject({
  boot_id: bootIdSchema,
  kicked: z.int().nonnegative(),
});
