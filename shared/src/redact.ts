import { decoyKeyId, findDecoyKeys, type TrapLogLine } from "./decoys.js";

/**
 * Credential redaction for what the trap records. The trap applies it before writing trap.jsonl,
 * and the agents apply it again before copying lines into the database, so a password, token or
 * key never reaches either. Decoy keys are kept as their short key ID, which is safe to log and
 * still tells the morning report which decoy was used. All functions here are pure.
 */
export const REDACTED = "[redacted]";

/** Header names whose values are credentials: `x-api-key`, `authorization`, `cookie`, and so on. */
const SECRET_HEADER = /token|secret|key|auth|session|cookie/i;
/** Query, form and JSON field names whose values are credentials (`pwd`, `password`, `api_key`...). */
const SECRET_FIELD = /pwd|pass|secret|token|key|auth|session|cookie|credential/i;

/** `"name": value` in JSON; the value may be cut short (a body preview ends mid-string). */
const JSON_FIELD = /"([^"\\]{1,128})"(\s*:\s*)("[^"\\]*(?:\\.[^"\\]*)*"?|[^\s,}\]{["][^\s,}\]]*)/g;
/** `name=value` in a query string or form body (also after `;`, `?` or whitespace). */
const FORM_FIELD = /(^|[?&;\s])([^=&;?\s]{1,128})=([^&;\s]*)/g;

export function isSecretHeader(name: string): boolean {
  return SECRET_HEADER.test(name);
}

export function isSecretField(name: string): boolean {
  let decoded = name;
  try {
    decoded = decodeURIComponent(name.replaceAll("+", " "));
  } catch {
    // Not valid percent-encoding: check the name as sent.
  }
  return SECRET_FIELD.test(decoded);
}

/** How a decoy key is recorded: its key ID only. */
export function decoyKeyMarker(key: string): string {
  return `[decoy-key:${decoyKeyId(key)}]`;
}

/** Every decoy key in `text` replaced by its marker. */
export function maskDecoyKeys(text: string): string {
  let out = text;
  for (const key of findDecoyKeys(text)) out = out.replaceAll(key, decoyKeyMarker(key));
  return out;
}

/** What a credential value is recorded as: the IDs of any decoy keys in it, otherwise the marker. */
export function secretValue(value: string): string {
  const keys = findDecoyKeys(value);
  return keys.length === 0 ? REDACTED : keys.map(decoyKeyMarker).join(" ");
}

/** One header value as recorded: credential headers redacted, decoy keys masked everywhere. */
export function redactHeaderValue(name: string, value: string): string {
  return isSecretHeader(name) ? secretValue(value) : maskDecoyKeys(value);
}

/**
 * A query string or body with credential values replaced: password-like fields in JSON and in
 * query or form encoding, then any decoy key left anywhere. Redact before cutting the text short,
 * so a key or value is never cut in half and left partly visible.
 */
export function redactText(text: string): string {
  const json = text.replace(JSON_FIELD, (match, name: string, colon: string, value: string) =>
    isSecretField(name) ? `"${name}"${colon}"${secretValue(value)}"` : match,
  );
  const form = json.replace(FORM_FIELD, (match, lead: string, name: string, value: string) =>
    isSecretField(name) && value !== "" ? `${lead}${name}=${secretValue(value)}` : match,
  );
  return maskDecoyKeys(form);
}

/** A request path as recorded: decoy keys masked in the path, credential fields in the query. */
export function redactPath(url: string): string {
  const at = url.indexOf("?");
  if (at < 0) return maskDecoyKeys(url);
  return `${maskDecoyKeys(url.slice(0, at))}${redactText(url.slice(at))}`;
}

/** A whole trap log line redacted again, for a reader that cannot trust its writer. */
export function redactTrapLogLine(line: TrapLogLine): TrapLogLine {
  return {
    ...line,
    path: redactPath(line.path),
    headers: Object.fromEntries(
      Object.entries(line.headers).map(([name, value]) => [name, redactHeaderValue(name, value)]),
    ),
    body_preview: redactText(line.body_preview),
  };
}
