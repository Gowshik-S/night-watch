import { closeSync, fstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  IDENTIFIER_PATTERN,
  TRAP_BODY_PREVIEW_BYTES,
  TRAP_LOG_FILE,
  redactHeaderValue,
  redactPath,
  redactText,
  type TrapLogLine,
} from "@night-watch/shared";

type HeaderValue = string | string[] | undefined;

export const MAX_RECORDED_HEADERS = 40;
const MAX_HEADER_VALUE = 256;
const MAX_PATH = 2048;
/**
 * How much text is redacted before it is cut to its recorded size: a credential that starts inside
 * the recorded part is always replaced whole, never cut in half and left partly visible.
 */
export const REDACT_WINDOW = 8 * 1024;

/** Printable ASCII only (anything else becomes `?`), so a line can't carry control characters. */
export function printable(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, "?");
}

/**
 * The headers as recorded: values of credential headers (cookie, authorization, x-api-key, any name
 * with token, secret, key, auth or session) replaced, decoy keys reduced to their key ID, sizes capped.
 */
export function recordHeaders(headers: Record<string, HeaderValue>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers).slice(0, MAX_RECORDED_HEADERS)) {
    if (value === undefined) continue;
    const key = printable(name.toLowerCase()).slice(0, 64);
    const text = Array.isArray(value) ? value.join(", ") : value;
    const shown = printable(text.slice(0, REDACT_WINDOW));
    out[key] = redactHeaderValue(key, shown).slice(0, MAX_HEADER_VALUE);
  }
  return out;
}

/**
 * The start of the body (TRAP_BODY_PREVIEW_BYTES), as printable text with password-like fields and
 * decoy keys masked.
 */
export function bodyPreview(body: unknown): string {
  let text: string;
  if (Buffer.isBuffer(body)) text = body.subarray(0, REDACT_WINDOW).toString("latin1");
  else if (typeof body === "string") text = body.slice(0, REDACT_WINDOW);
  else return "";
  return redactText(printable(text)).slice(0, TRAP_BODY_PREVIEW_BYTES);
}

export function visitorFrom(header: HeaderValue): string | null {
  const raw = (Array.isArray(header) ? header[0] : header)?.trim();
  return raw !== undefined && IDENTIFIER_PATTERN.test(raw) ? raw : null;
}

/** The path and query as recorded: credential fields in the query and decoy keys masked. */
export function recordPath(url: string): string {
  const path = redactPath(printable(url.slice(0, REDACT_WINDOW))).slice(0, MAX_PATH);
  return path === "" ? "/" : path;
}

/**
 * Appends one JSON line per request to `<dir>/trap.jsonl` (never renamed, only appended). Once the
 * file reaches `maxBytes`, further lines are dropped and counted, so disk use stays bounded.
 */
export class TrapLog {
  private readonly fd: number;
  private size: number;
  private seq = 0;
  private closed = false;
  dropped = 0;

  constructor(
    dir: string,
    private readonly maxBytes: number,
  ) {
    mkdirSync(dir, { recursive: true });
    this.fd = openSync(join(dir, TRAP_LOG_FILE), "a");
    this.size = fstatSync(this.fd).size;
  }

  write(line: Omit<TrapLogLine, "seq">): void {
    if (this.closed) return;
    const full: TrapLogLine = { ...line, seq: this.seq };
    this.seq += 1;
    const bytes = Buffer.from(`${JSON.stringify(full)}\n`, "utf8");
    if (this.size + bytes.length > this.maxBytes) {
      this.dropped += 1;
      return;
    }
    try {
      writeSync(this.fd, bytes);
      this.size += bytes.length;
    } catch {
      this.dropped += 1;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
  }
}
