import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ssh2 from "ssh2";
import { writeFileAtomic } from "./atomic.js";

export const ED25519_KEY_FILE = "ssh_host_ed25519_key";
export const RSA_KEY_FILE = "ssh_host_rsa_key";
export const SALT_FILE = "log_salt";
export const RSA_BITS = 3072;

const { utils } = ssh2;

export interface HostKeys {
  /** OpenSSH-format private keys, ed25519 first (what OpenSSH offers first too). */
  readonly keys: readonly string[];
  /** Salt for the short password hashes in the log; random per install, never logged. */
  readonly salt: Buffer;
  /** True when this call created the keys (first start, or a new key folder). */
  readonly created: boolean;
}

function readOrCreate(path: string, create: () => string): { value: string; created: boolean } {
  if (existsSync(path)) {
    // Tighten the mode in case the file was copied in with looser permissions.
    chmodSync(path, 0o600);
    return { value: readFileSync(path, "utf8"), created: false };
  }
  const value = create();
  writeFileAtomic(path, value, 0o600);
  return { value, created: true };
}

/**
 * Loads the decoy's host keys from `dir`, generating them on first start: one ed25519 and one RSA
 * 3072 key, written with mode 0600, so the fingerprint attackers see stays the same across
 * restarts. Also loads (or creates) the log's hash salt.
 */
export function loadHostKeys(dir: string): HostKeys {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ed25519 = readOrCreate(
    join(dir, ED25519_KEY_FILE),
    () => utils.generateKeyPairSync("ed25519").private,
  );
  const rsa = readOrCreate(
    join(dir, RSA_KEY_FILE),
    () => utils.generateKeyPairSync("rsa", { bits: RSA_BITS }).private,
  );
  const salt = readOrCreate(join(dir, SALT_FILE), () => randomBytes(32).toString("hex"));
  for (const key of [ed25519.value, rsa.value]) {
    const parsed = utils.parseKey(key);
    if (parsed instanceof Error) throw new Error(`a host key in ${dir} can't be read`);
  }
  return {
    keys: [ed25519.value, rsa.value],
    salt: Buffer.from(salt.value.trim(), "hex"),
    created: ed25519.created || rsa.created,
  };
}
