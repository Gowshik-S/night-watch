import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { TrySemaphore } from "./semaphore.js";

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

const KEY_LENGTH = 32;

export const credentialsSchema = z.strictObject({
  username: z.string().regex(/^[a-z0-9_.-]{3,32}$/, "3-32 of a-z 0-9 _ . -"),
  password: z.string().min(8).max(128),
});

export type Credentials = z.infer<typeof credentialsSchema>;

interface StoredUser {
  readonly salt: Buffer;
  readonly hash: Buffer;
}

export async function hashPassword(password: string, salt: Buffer): Promise<Buffer> {
  return scryptAsync(password, salt, KEY_LENGTH);
}

/**
 * Fake in-memory user store. Passwords are hashed with scrypt and never stored or logged in
 * plain text. Holds at most `maxUsers`; the oldest account is dropped when it's full, so a
 * registration flood can't use up memory overnight. At most `maxConcurrentHashes` scrypt calls run
 * at once; beyond that, `register` and `verify` throw BusyError (503) instead of queueing.
 */
export class UserStore {
  private readonly users = new Map<string, StoredUser>();
  /** Hash checked when the user doesn't exist, so a miss takes as long as a wrong password. */
  private readonly decoy: Promise<StoredUser>;
  private readonly hashing: TrySemaphore;

  constructor(
    private readonly maxUsers = 10_000,
    maxConcurrentHashes = 4,
  ) {
    this.hashing = new TrySemaphore(maxConcurrentHashes);
    const salt = randomBytes(16);
    this.decoy = hashPassword(randomBytes(16).toString("hex"), salt).then((hash) => ({
      salt,
      hash,
    }));
  }

  get size(): number {
    return this.users.size;
  }

  /** Returns false when the username is taken. */
  async register({ username, password }: Credentials): Promise<boolean> {
    if (this.users.has(username)) return false;
    const salt = randomBytes(16);
    const hash = await this.hashing.run(() => hashPassword(password, salt));
    if (this.users.has(username)) return false;
    if (this.users.size >= this.maxUsers) {
      const oldest = this.users.keys().next();
      if (oldest.done !== true) this.users.delete(oldest.value);
    }
    this.users.set(username, { salt, hash });
    return true;
  }

  async verify({ username, password }: Credentials): Promise<boolean> {
    const user = this.users.get(username);
    const stored = user ?? (await this.decoy);
    const hash = await this.hashing.run(() => hashPassword(password, stored.salt));
    return timingSafeEqual(hash, stored.hash) && user !== undefined;
  }
}
