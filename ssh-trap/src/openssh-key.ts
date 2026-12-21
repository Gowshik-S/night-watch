import { generateKeyPairSync, randomBytes } from "node:crypto";

const MAGIC = Buffer.from("openssh-key-v1\0", "latin1");
const ED25519_NAME = "ssh-ed25519";
const ED25519_BYTES = 32;
/** Unencrypted keys pad their private section to the "none" cipher's block size. */
const BLOCK_SIZE = 8;
const LINE_LENGTH = 70;
/** The PEM label, kept apart from the dashes so no literal key header sits in this file. */
const PEM_LABEL = "OPENSSH PRIVATE KEY";

function uint32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

/** An SSH wire-format "string": a 4-byte big-endian length, then the bytes. */
function sshString(value: Buffer | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  return Buffer.concat([uint32(bytes.length), bytes]);
}

function pad(section: Buffer): Buffer {
  const length = (BLOCK_SIZE - (section.length % BLOCK_SIZE)) % BLOCK_SIZE;
  const padding = Buffer.alloc(length);
  for (let i = 0; i < length; i++) padding[i] = i + 1;
  return Buffer.concat([section, padding]);
}

function wrap(base64: string): string {
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += LINE_LENGTH) lines.push(base64.slice(i, i + LINE_LENGTH));
  return lines.join("\n");
}

/**
 * Encodes a raw ed25519 key pair (32-byte seed, 32-byte public key) as an unencrypted OpenSSH
 * private key. Every byte of the public key is kept, including leading zeros: ssh2's own key
 * generator strips those, which leaves about 1 key in 256 unreadable.
 */
export function encodeOpenSshEd25519(seed: Buffer, publicKey: Buffer, checkInt?: number): string {
  if (seed.length !== ED25519_BYTES || publicKey.length !== ED25519_BYTES)
    throw new Error("an ed25519 seed and public key are 32 bytes each");
  const check = checkInt ?? randomBytes(4).readUInt32BE();
  const publicBlob = Buffer.concat([sshString(ED25519_NAME), sshString(publicKey)]);
  const privateSection = pad(
    Buffer.concat([
      uint32(check),
      uint32(check),
      sshString(ED25519_NAME),
      sshString(publicKey),
      sshString(Buffer.concat([seed, publicKey])),
      sshString(""),
    ]),
  );
  const body = Buffer.concat([
    MAGIC,
    sshString("none"),
    sshString("none"),
    sshString(""),
    uint32(1),
    sshString(publicBlob),
    sshString(privateSection),
  ]);
  return `-----BEGIN ${PEM_LABEL}-----\n${wrap(body.toString("base64"))}\n-----END ${PEM_LABEL}-----\n`;
}

/** Generates a new ed25519 key pair with node:crypto and returns it in OpenSSH format. */
export function generateEd25519(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  if (jwk.d === undefined || jwk.x === undefined) throw new Error("ed25519 key export failed");
  return encodeOpenSshEd25519(Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url"));
}

/** Generates a new RSA key with node:crypto as a PKCS#1 PEM, a format ssh2 reads natively. */
export function generateRsa(bits: number): string {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: bits,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  return privateKey;
}
