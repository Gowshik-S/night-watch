import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { RequestLogLine } from "@night-watch/shared";

export const REQUEST_LOG_FILE = "requests.jsonl";

export interface RequestLogOptions {
  readonly dir: string;
  /** Rotate once the current file reaches this many bytes. */
  readonly maxBytes: number;
  /** How many rotated files to keep (`requests.jsonl.1` is the newest). */
  readonly maxFiles: number;
}

/** Name of the n-th rotated file; 0 is the live file. */
export function rotatedName(n: number): string {
  return n === 0 ? REQUEST_LOG_FILE : `${REQUEST_LOG_FILE}.${String(n)}`;
}

/** The line without `seq`; the writer assigns it. */
export type UnsequencedLine = Omit<RequestLogLine, "seq">;

/**
 * Appends one JSON line per request to `requests.jsonl`, with a per-process monotonic `seq`.
 * Size-based rotation: the full file is fsynced, closed and shifted to `requests.jsonl.1`.
 * Writes are synchronous, so lines are never interleaved or reordered.
 */
export class RequestLogWriter {
  private fd: number | undefined;
  private size: number;
  private nextSeq = 0;

  constructor(private readonly options: RequestLogOptions) {
    mkdirSync(options.dir, { recursive: true });
    this.fd = openSync(this.path(0), "a");
    this.size = fstatSync(this.fd).size;
  }

  /** Writes one line and returns it with its sequence number. */
  write(line: UnsequencedLine): RequestLogLine {
    if (this.fd === undefined) throw new Error("request log is closed");
    const { ts, ...rest } = line;
    const full: RequestLogLine = { ts, seq: this.nextSeq, ...rest };
    this.nextSeq += 1;
    const bytes = Buffer.from(`${JSON.stringify(full)}\n`, "utf8");
    const fd =
      this.size > 0 && this.size + bytes.length > this.options.maxBytes ? this.rotate() : this.fd;
    writeSync(fd, bytes);
    this.size += bytes.length;
    return full;
  }

  /** Flushes to disk and closes. Safe to call twice. */
  close(): void {
    if (this.fd === undefined) return;
    fsyncSync(this.fd);
    closeSync(this.fd);
    this.fd = undefined;
  }

  /** Closes the full file, shifts the rotated ones up by one and opens a fresh live file. */
  private rotate(): number {
    this.close();
    rmSync(this.path(this.options.maxFiles), { force: true });
    for (let n = this.options.maxFiles - 1; n >= 0; n -= 1) {
      if (existsSync(this.path(n))) renameSync(this.path(n), this.path(n + 1));
    }
    const fd = openSync(this.path(0), "a");
    this.fd = fd;
    this.size = 0;
    return fd;
  }

  private path(n: number): string {
    return join(this.options.dir, rotatedName(n));
  }
}
