import { createHash, timingSafeEqual } from "node:crypto";

/** Shortest internal token accepted. 32 characters is what `openssl rand -hex 16` prints. */
export const MIN_TOKEN_LENGTH = 32;

/** Words that mark a value copied from an example file instead of a real secret. */
const PLACEHOLDER_WORDS = ["replace", "example", "changeme"] as const;

/**
 * Why an internal token can't be used, or undefined when it can. Rejects short values and
 * placeholders such as the one in `.env.example`, so a copied example never opens the limits API.
 */
export function internalTokenProblem(token: string | undefined): string | undefined {
  const value = token?.trim() ?? "";
  if (value === "") return "NW_INTERNAL_TOKEN is not set";
  if (value.length < MIN_TOKEN_LENGTH)
    return `NW_INTERNAL_TOKEN must be at least ${String(MIN_TOKEN_LENGTH)} characters`;
  const lower = value.toLowerCase();
  const word = PLACEHOLDER_WORDS.find((w) => lower.includes(w));
  if (word !== undefined) return `NW_INTERNAL_TOKEN looks like a placeholder (contains "${word}")`;
  return undefined;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Compares an `Authorization: Bearer <token>` header with the expected token in constant time (both
 * are hashed first). Used by every internal API: the demo shop's limits API and the ssh-trap's.
 */
export function tokenMatches(authorization: string | undefined, expected: string): boolean {
  const prefix = "Bearer ";
  const given =
    authorization?.startsWith(prefix) === true ? authorization.slice(prefix.length) : "";
  return timingSafeEqual(digest(given), digest(expected)) && given !== "";
}

/** The trimmed token when it is usable, otherwise undefined. */
export function usableInternalToken(token: string | undefined): string | undefined {
  return internalTokenProblem(token) === undefined ? token?.trim() : undefined;
}
