import { closeSync, fstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  IDENTIFIER_PATTERN,
  TRAP_BODY_PREVIEW_BYTES,
  TRAP_LOG_FILE,
  type TrapLogLine,
} from "@night-watch/shared";

type HeaderValue = string | string[] | undefined;

/** Headers whose values are never recorded. */
export const REDACTED_HEADERS = new Set(["cookie", "authorization", "proxy-authorization"]);
export const MAX_RECORDED_HEADERS = 40;
const MAX_HEADER_VALUE = 256;
const MAX_PATH = 2048;

/** Printable ASCII only (anything else becomes `?`), so a line can't carry control characters. */
export function printable(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, "?");
}

/** The headers as recorded: cookie and authorization values replaced, sizes capped. */
export function recordHeaders(headers: Record<string, HeaderValue>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers).slice(0, MAX_RECORDED_HEADERS)) {
    if (value === undefined) continue;
    const key = printable(name.toLowerCase()).slice(0, 64);
    const text = Array.isArray(value) ? value.join(", ") : value;
    out[key] = REDACTED_HEADERS.has(key)
      ? "[redacted]"
      : printable(text).slice(0, MAX_HEADER_VALUE);
  }
  return out;
}

/** The first TRAP_BODY_PREVIEW_BYTES bytes of the body, as printable text. */
export function bodyPreview(body: unknown): string {
  if (Buffer.isBuffer(body))
    return printable(body.subarray(0, TRAP_BODY_PREVIEW_BYTES).toString("latin1"));
  if (typeof body === "string") return printable(body.slice(0, TRAP_BODY_PREVIEW_BYTES));
  return "";
}

export function visitorFrom(header: HeaderValue): string | null {
  const raw = (Array.isArray(header) ? header[0] : header)?.trim();
  return raw !== undefined && IDENTIFIER_PATTERN.test(raw) ? raw : null;
}

export function recordPath(url: string): string {
  const path = printable(url).slice(0, MAX_PATH);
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
