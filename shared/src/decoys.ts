import { z } from "zod";
import { identifierSchema, isoTimestampSchema } from "./schemas/common.js";
import { bootIdSchema } from "./schemas/request-log.js";

/**
 * Decoys: pages no real customer ever asks for. The demo shop serves them, logs every hit with
 * `decoy: true`, and Sentinel treats a hit as strong evidence of an attacker. This list is the one
 * place they are configured.
 */
export const DECOYS = [
  { path: "/.env", prefix: "/.env", name: "env", kind: "config" },
  { path: "/config.json", prefix: "/config.json", name: "config-json", kind: "config" },
  { path: "/wp-admin", prefix: "/wp-admin", name: "wp-admin", kind: "login" },
  { path: "/wp-login.php", prefix: "/wp-login.php", name: "wp-login", kind: "login" },
  { path: "/phpmyadmin", prefix: "/phpmyadmin", name: "phpmyadmin", kind: "login" },
  { path: "/backup.sql", prefix: "/backup.sql", name: "backup-sql", kind: "dump" },
  // Anything inside /.git (/.git/HEAD, /.git/index) counts, not only the page served.
  { path: "/.git/config", prefix: "/.git", name: "git-config", kind: "git" },
] as const;

export type Decoy = (typeof DECOYS)[number];
export type DecoyName = Decoy["name"];
export type DecoyKind = Decoy["kind"];

export const DECOY_PATHS: readonly string[] = DECOYS.map((decoy) => decoy.path);

/**
 * A request path as decoy matching sees it: no query string or fragment, lowercase, repeated
 * slashes collapsed and no trailing slash. So `/wp-admin/`, `/phpMyAdmin/` and `//.ENV` all match.
 */
export function normaliseDecoyPath(path: string): string {
  const bare = path.split(/[?#]/, 1)[0] ?? "";
  const collapsed = bare.toLowerCase().replace(/\/{2,}/g, "/");
  // With repeated slashes collapsed, at most one trailing slash is left to drop.
  const trimmed =
    collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
  return trimmed === "" ? "/" : trimmed;
}

/**
 * Whether `path` is `prefix` or lies inside it (`/.git` matches `/.git/HEAD` but not `/.github`).
 * Both are compared normalised (see `normaliseDecoyPath`).
 */
export function matchesDecoyPrefix(path: string, prefix: string): boolean {
  const p = normaliseDecoyPath(path);
  const root = normaliseDecoyPath(prefix);
  return p === root || p.startsWith(`${root}/`);
}

/** Whether `path` matches any of `prefixes` (see `matchesDecoyPrefix`). */
export function isDecoyPath(path: string, prefixes: Iterable<string>): boolean {
  for (const prefix of prefixes) if (matchesDecoyPrefix(path, prefix)) return true;
  return false;
}

/** The decoy `path` falls under (normalised, prefix match), or undefined for any other path. */
export function decoyFor(path: string): Decoy | undefined {
  return DECOYS.find((decoy) => matchesDecoyPrefix(path, decoy.prefix));
}

/**
 * The decoy key: a fake API key inside the fake config files. It is useless everywhere; anyone who
 * sends it read a decoy file. Format: `svck_live_` and 32 lowercase hex digits. The prefix is
 * neutral on purpose (it does not say "decoy" and matches no real provider's key format), so an
 * attacker has no reason to skip it; the server still recognises it by this exact pattern.
 * `nwdecoy_` keys from an older database are still recognised, but never issued.
 */
export const DECOY_KEY_PREFIX = "svck_live_";
export const LEGACY_DECOY_KEY_PREFIX = "nwdecoy_";
export const DECOY_KEY_PATTERN = /^(?:svck_live_|nwdecoy_)[0-9a-f]{32}$/;
const DECOY_KEY_SEARCH = /(?:svck_live_|nwdecoy_)[0-9a-f]{32}/g;
const DECOY_KEY_HEX_DIGITS = 32;
export const decoyKeySchema = z.string().regex(DECOY_KEY_PATTERN, "must be a decoy key");

/** A short ID for a decoy key, safe to log: its first 12 hex digits. */
export const DECOY_KEY_ID_PATTERN = /^[0-9a-f]{12}$/;
export const decoyKeyIdSchema = z.string().regex(DECOY_KEY_ID_PATTERN, "must be a decoy key ID");

export function decoyKeyId(key: string): string {
  if (!DECOY_KEY_PATTERN.test(key)) throw new Error("decoyKeyId: not a decoy key");
  const hex = key.slice(key.length - DECOY_KEY_HEX_DIGITS);
  return hex.slice(0, 12);
}

/** A new random decoy key (Web Crypto, so it works wherever the shared package runs). */
export function newDecoyKey(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return `${DECOY_KEY_PREFIX}${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Every distinct decoy-key-shaped string in `text`, in order of first appearance. */
export function findDecoyKeys(text: string): string[] {
  return [...new Set(text.match(DECOY_KEY_SEARCH) ?? [])];
}

/** Most retired keys the demo shop keeps recognising. */
export const MAX_RETIRED_DECOY_KEYS = 100;

/** Body of `PUT /internal/decoy-key`: the active key, and retired keys still worth recognising. */
export const decoyKeyRequestSchema = z.strictObject({
  /** The rotation that issued `key`; the same request again is a no-op. */
  action_id: identifierSchema,
  key: decoyKeySchema,
  retired: z.array(decoyKeySchema).max(MAX_RETIRED_DECOY_KEYS),
});
export type DecoyKeyRequest = z.infer<typeof decoyKeyRequestSchema>;

/** `GET /internal/decoy-key` and the answer to a `PUT`: which key the shop serves now. */
export const decoyKeyStateSchema = z.strictObject({
  boot_id: bootIdSchema,
  key_id: decoyKeyIdSchema,
  /** The action that issued the key, or null for the shop's own key from start-up. */
  action_id: identifierSchema.nullable(),
  retired: z.int().nonnegative(),
  /** True only on the `PUT` that changed the key. */
  applied: z.boolean(),
});
export type DecoyKeyState = z.infer<typeof decoyKeyStateSchema>;

/** The trap app's log file name, inside `NW_TRAP_LOG_DIR`. */
export const TRAP_LOG_FILE = "trap.jsonl";
export const TRAP_BODY_PREVIEW_BYTES = 512;

/** One line of `trap.jsonl`: one request the trap app received. Never holds cookie or auth values. */
export const trapLogLineSchema = z.strictObject({
  ts: isoTimestampSchema,
  /** Write order within one trap process. */
  seq: z.int().nonnegative(),
  /** From `X-Visitor-Id`, when it is a usable identifier. */
  visitor_id: identifierSchema.nullable(),
  method: z.string().min(1).max(16),
  /** Path and query as sent (cut to 2048 characters). */
  path: z.string().min(1).max(2048),
  status: z.int().min(100).max(599),
  headers: z.record(z.string().max(64), z.string().max(256)),
  body_bytes: z.int().nonnegative(),
  body_preview: z.string().max(TRAP_BODY_PREVIEW_BYTES * 4),
  delay_ms: z.int().nonnegative(),
});
export type TrapLogLine = z.infer<typeof trapLogLineSchema>;
