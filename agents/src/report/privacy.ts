/**
 * Privacy for everything that leaves the database in a report: no real addresses (the last part of
 * every IP address is masked, even the demo's documentation ranges) and no raw attacker text beyond
 * short, plain previews.
 */
const IPV4 = /\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b/g;
/** Two or more colon groups with a hex letter or `::`, so clock times like 03:12:45 are left alone. */
const IPV6 = /\b[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}\b/gi;

function maskV6(match: string): string {
  if (!/[a-f]/i.test(match) && !match.includes("::")) return match;
  const groups = match.split(":").filter((g) => g !== "");
  return `${groups.slice(0, 2).join(":")}:…:x`;
}

/** Masks the last octet of IPv4 addresses and the tail of IPv6 addresses inside `text`. */
export function maskAddresses(text: string): string {
  return text.replace(IPV4, "$1.x").replace(IPV6, maskV6);
}

export const MAX_PREVIEW_CHARS = 32;

/**
 * A short preview of attacker-chosen text (a path, a visitor id): only letters, digits and
 * `/ . _ - ?` survive (no markdown, quotes or angle brackets), cut to `max` characters.
 */
export function preview(text: string, max = MAX_PREVIEW_CHARS): string {
  const plain = maskAddresses(text).replace(/[^A-Za-z0-9/._\-?]/g, "?");
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

/** Free text from an agent (evidence, notes): addresses masked, markup characters removed, cut short. */
export function safeText(text: string, max = 200): string {
  const plain = maskAddresses(text)
    .replace(/[`<>|*_[\]#\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

/** Webhook URLs carry a token: only ever show the host. */
export function redactUrl(url: string): string {
  try {
    return `${new URL(url).host}/…`;
  } catch {
    return "(invalid url)";
  }
}
