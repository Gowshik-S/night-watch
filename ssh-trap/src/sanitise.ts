import { createHmac } from "node:crypto";
import { redactText } from "@night-watch/shared";

/** Printable ASCII only (anything else becomes `?`), so a log line can't carry control characters. */
export function printable(text: string): string {
  let out = "";
  for (const char of text) out += char >= " " && char <= "~" ? char : "?";
  return out;
}

/** Attacker-typed text as logged: printable, credential-looking fields redacted, cut to `max`. */
export function sanitise(text: string, max: number): string {
  // Redact a little more than is kept, so a credential at the cut is replaced whole.
  return redactText(printable(text.slice(0, max * 4))).slice(0, max);
}

/**
 * A short salted hash of a password (12 hex digits of HMAC-SHA256), so the morning report can say
 * "the same password was tried from 40 addresses" without anyone ever seeing the password.
 */
export function passwordHash(password: string, salt: Buffer): string {
  return createHmac("sha256", salt).update(password, "utf8").digest("hex").slice(0, 12);
}
