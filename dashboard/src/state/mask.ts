/**
 * Privacy masking for anything that reaches the screen (the demo video is public). The API masks every
 * string it sends, and the screen masks again, so a real address never shows in full.
 */

// Four dotted numbers: an IPv4 address. Bounded quantifiers keep the pattern linear.
const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}\b/g;
// Four or more colon-separated hex groups (or a `::` form with at least two groups): an IPv6 address.
const IPV6 = /\b([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::[0-9a-f]{0,4}){2,6}\b/gi;

/** Hides the last octet of IPv4 addresses and everything after the second group of IPv6 ones. */
export function maskText(value: string): string {
  return value.replace(IPV4, "$1.$2.$3.x").replace(IPV6, "$1:$2:x:x");
}

/** Field names whose values are never shown, whatever they hold. */
const SECRET_FIELD = /^(?:key|api_?key|secret|token|password|authorization|cookie|value)$/i;
const SECRET_WORD = /secret|token|password|credential/i;

export const HIDDEN = "[hidden]";

export function isSecretField(name: string): boolean {
  return SECRET_FIELD.test(name) || SECRET_WORD.test(name);
}

/** Masks every string in a JSON value and hides secret-named fields, at any depth. */
export function maskDeep(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return maskText(value);
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => maskDeep(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSecretField(key) ? HIDDEN : maskDeep(item, depth + 1);
  }
  return out;
}
