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

const WORD_CHAR = /^\w$/;
const SCHEME_CHAR = /^[A-Za-z0-9+.-]$/;
const LETTER = /^[A-Za-z]$/;

/**
 * Where the first URL in `word` (text without whitespace) starts, or -1. A URL starts at a letter
 * that begins a word and is followed by `scheme://` or `www.` plus at least one more character;
 * it runs to the end of the word. Linear time: the scan goes right to left and keeps where the
 * scheme characters after each position end, instead of re-reading them for every start.
 */
export function urlStart(word: string): number {
  let start = -1;
  let schemeEnd = word.length;
  for (let at = word.length - 1; at >= 0; at -= 1) {
    if (!SCHEME_CHAR.test(word[at + 1] ?? "")) schemeEnd = at + 1;
    const wordStart = at === 0 || !WORD_CHAR.test(word[at - 1] ?? "");
    if (!wordStart || !LETTER.test(word[at] ?? "")) continue;
    const scheme = word.startsWith("://", schemeEnd) && schemeEnd + 3 < word.length;
    const www = word.slice(at, at + 4).toLowerCase() === "www." && at + 4 < word.length;
    if (scheme || www) start = at;
  }
  return start;
}

/**
 * Replaces every URL, with or without a scheme (`https://x`, `www.x`), up to the next whitespace,
 * with what `replace` returns for it.
 */
export function replaceUrls(text: string, replace: (url: string) => string): string {
  return text
    .split(/(\s+)/)
    .map((part) => {
      const at = urlStart(part);
      return at === -1 ? part : part.slice(0, at) + replace(part.slice(at));
    })
    .join("");
}

/** The first index at or after `from` holding `a` or `b`, or -1. Stops at the first one found. */
function firstOf(text: string, from: number, a: string, b: string): number {
  for (let i = from; i < text.length; i += 1) if (text[i] === a || text[i] === b) return i;
  return -1;
}

/**
 * Replaces every markdown link or image, `[text](target)` or `![alt](target)` (text and target on
 * one line, the text without `]`, the target without `)`), with its text. One pass, linear time:
 * when a `[` cannot start a link, no `[` before the `]`, `)` or line end that stopped it can
 * either, so the scan jumps past that point instead of retrying.
 */
export function unlinkMarkdown(text: string): string {
  let out = "";
  let copied = 0;
  let open = text.indexOf("[");
  while (open !== -1) {
    const close = firstOf(text, open + 1, "]", "\n");
    if (close === -1) break;
    if (text[close] !== "]" || text[close + 1] !== "(") {
      open = text.indexOf("[", close + 1);
      continue;
    }
    const end = firstOf(text, close + 2, ")", "\n");
    if (end === -1) break;
    if (text[end] === "\n") {
      open = text.indexOf("[", end + 1);
      continue;
    }
    const start = open > copied && text[open - 1] === "!" ? open - 1 : open;
    out += text.slice(copied, start) + text.slice(open + 1, close);
    copied = end + 1;
    open = text.indexOf("[", copied);
  }
  return out + text.slice(copied);
}

/**
 * Removes links from free text: markdown links keep only their words, and bare URLs become
 * "(link removed)", except the exact links in `allowed` (the summary's pull request links).
 */
export function stripLinks(text: string, allowed: ReadonlySet<string> = new Set()): string {
  return replaceUrls(unlinkMarkdown(text), (url) => (allowed.has(url) ? url : "(link removed)"));
}

/** A headline that is safe anywhere: one line, no links or markup, at most `max` characters. */
export function safeHeadline(text: string, max = 240): string {
  return safeText(text, max);
}

/**
 * Markup characters, plus every `_` that does not sit between two letters or digits. So snake_case
 * and env var names (ANTHROPIC_API_KEY) keep their underscores, while `_emphasis_`, `__bold__` and
 * leading or trailing underscores lose theirs. A kept `_` can't start or end emphasis in CommonMark
 * (GitHub). One character per alternative with a one-character lookaround, so linear time.
 */
const MARKUP = /[`<>|*[\]#\\]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu;

/** Removes markup characters from `text`, keeping only underscores inside words. */
export function stripMarkup(text: string): string {
  return text.replace(MARKUP, "");
}

/**
 * Escapes the underscores (in names, or allowed in previews) of plain text for Discord, whose
 * markdown is looser than CommonMark: `\_` shows as `_` and never turns into emphasis.
 */
export function escapeDiscord(text: string): string {
  return text.replaceAll("_", String.raw`\_`);
}

/** Free text from an agent (evidence, notes): addresses masked, links and markup characters removed, cut short. */
export function safeText(text: string, max = 200): string {
  const plain = stripMarkup(maskAddresses(stripLinks(text)))
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

/** An email address as reports and logs show it: the first letter and the domain (`g…@example.com`). */
export function maskEmail(address: string): string {
  const at = address.lastIndexOf("@");
  if (at < 1) return "…";
  return `${address.slice(0, 1)}…${address.slice(at)}`;
}

/** Webhook URLs carry a token: only ever show the host. */
export function redactUrl(url: string): string {
  try {
    return `${new URL(url).host}/…`;
  } catch {
    return "(invalid url)";
  }
}
