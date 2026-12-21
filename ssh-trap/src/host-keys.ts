import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ssh2 from "ssh2";
import { writeFileAtomic } from "./atomic.js";
import { generateEd25519, generateRsa } from "./openssh-key.js";

export const ED25519_KEY_FILE = "ssh_host_ed25519_key";
export const RSA_KEY_FILE = "ssh_host_rsa_key";
export const SALT_FILE = "log_salt";
export const RSA_BITS = 3072;
/** How many fresh keys to try before giving up; a good generator needs exactly one. */
export const MAX_KEY_ATTEMPTS = 10;

const { utils } = ssh2;

export type HostKeyKind = "ed25519" | "rsa";
/** Makes one new private key of the given kind (injectable so tests can return bad keys). */
export type KeyGenerator = (kind: HostKeyKind) => string;

export interface HostKeys {
  /** Private keys ssh2 can read, ed25519 first (what OpenSSH offers first too). */
  readonly keys: readonly string[];
  /** Salt for the short password hashes in the log; random per install, never logged. */
  readonly salt: Buffer;
  /** True when this call created a key file that wasn't there (first start, or a new key folder). */
  readonly created: boolean;
  /** Key files that were on disk but unreadable and got replaced; the caller should warn. */
  readonly replaced: readonly string[];
}

export interface LoadHostKeysOptions {
  readonly generate?: KeyGenerator;
}

/** ed25519 in OpenSSH format and RSA as PKCS#1 PEM, both made with node:crypto. */
export function generateHostKey(kind: HostKeyKind): string {
  return kind === "ed25519" ? generateEd25519() : generateRsa(RSA_BITS);
}

export function isReadableKey(key: string): boolean {
  return !(utils.parseKey(key) instanceof Error);
}

/** Generates keys until one parses, so an unreadable key is never written to disk. */
export function createReadableKey(
  kind: HostKeyKind,
  generate: KeyGenerator = generateHostKey,
  attempts = MAX_KEY_ATTEMPTS,
): string {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const key = generate(kind);
    if (isReadableKey(key)) return key;
  }
  throw new Error(`no readable ${kind} host key after ${String(attempts)} tries`);
}

interface Loaded {
  readonly value: string;
  readonly created: boolean;
  readonly replaced: boolean;
}

function readOrCreate(
  path: string,
  create: () => string,
  isValid: (value: string) => boolean = () => true,
): Loaded {
  if (existsSync(path)) {
    // Tighten the mode in case the file was copied in with looser permissions.
    chmodSync(path, 0o600);
    const value = readFileSync(path, "utf8");
    if (isValid(value)) return { value, created: false, replaced: false };
    const fresh = create();
    writeFileAtomic(path, fresh, 0o600);
    return { value: fresh, created: false, replaced: true };
  }
  const value = create();
  writeFileAtomic(path, value, 0o600);
  return { value, created: true, replaced: false };
}

/**
 * Loads the decoy's host keys from `dir`, generating them on first start: one ed25519 and one RSA
 * 3072 key, written with mode 0600, so the fingerprint attackers see stays the same across
 * restarts. A key file that can't be parsed is replaced with a fresh key (and listed in
 * `replaced`) instead of stopping the decoy. Also loads (or creates) the log's hash salt.
 */
export function loadHostKeys(dir: string, options: LoadHostKeysOptions = {}): HostKeys {
  const generate = options.generate ?? generateHostKey;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const load = (file: string, kind: HostKeyKind): Loaded =>
    readOrCreate(join(dir, file), () => createReadableKey(kind, generate), isReadableKey);
  const ed25519 = load(ED25519_KEY_FILE, "ed25519");
  const rsa = load(RSA_KEY_FILE, "rsa");
  const salt = readOrCreate(join(dir, SALT_FILE), () => randomBytes(32).toString("hex"));
  const replaced: string[] = [];
  if (ed25519.replaced) replaced.push(ED25519_KEY_FILE);
  if (rsa.replaced) replaced.push(RSA_KEY_FILE);
  return {
    keys: [ed25519.value, rsa.value],
    salt: Buffer.from(salt.value.trim(), "hex"),
    created: ed25519.created || rsa.created,
    replaced,
  };
}
