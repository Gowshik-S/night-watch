import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  writeSync as fsWriteSync,
} from "node:fs";
import { join } from "node:path";
import {
  MAX_SEGMENT_NUMBER,
  segmentName,
  sortSegments,
  type RequestLogLine,
} from "@night-watch/shared";

export interface RequestLogOptions {
  readonly dir: string;
  /** This demo-shop process's boot ID; it goes into every line and every segment name. */
  readonly bootId: string;
  /** Start a new segment once the current one reaches this many bytes. */
  readonly maxBytes: number;
  /** How many segments to keep in the folder (across restarts); the oldest are deleted. */
  readonly maxFiles: number;
}

/** File-system calls the writer makes, replaceable in tests to simulate failing disks. */
export interface LogFs {
  open(path: string): number;
  write(fd: number, buffer: Buffer, offset: number, length: number): number;
  fsync(fd: number): void;
  close(fd: number): void;
}

export const nodeLogFs: LogFs = {
  open: (path) => openSync(path, "a"),
  write: (fd, buffer, offset, length) => fsWriteSync(fd, buffer, offset, length),
  fsync: (fd) => {
    fsyncSync(fd);
  },
  close: (fd) => {
    closeSync(fd);
  },
};

/** The line without `boot_id` and `seq`; the writer adds them. */
export type UnsequencedLine = Omit<RequestLogLine, "boot_id" | "seq">;

/** How the request log is doing, for `/health`. */
export interface LogHealth {
  readonly ok: boolean;
  readonly segment: string | undefined;
  readonly lines_written: number;
  readonly lines_dropped: number;
  readonly write_errors: number;
  readonly last_error: string | undefined;
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) return String(error.code);
  return error instanceof Error ? error.message.slice(0, 100) : "unknown error";
}

/** Writes all of `buffer`, looping over short writes. */
export function writeFully(fs: LogFs, fd: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.write(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error("write made no progress");
    offset += written;
  }
}

/** fsyncs a folder so a newly created file's entry survives a power cut (best effort). */
export function fsyncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some platforms can't fsync a folder; the file's own fsync still protects its contents.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Appends one JSON line per request to the current segment, `requests-<boot_id>-<n>.jsonl`.
 * Segments are never renamed: a full one is fsynced and closed, then the next `n` is created, so a
 * reader holding (segment, byte offset) never loses its place. Each process starts a new segment,
 * numbered after the highest one in the folder. Every line carries `boot_id` and a per-process
 * `seq`. Writes are synchronous, so lines are never interleaved; a failed write starts a fresh
 * segment and logging carries on (the failure shows in `health()`).
 */
export class RequestLogWriter {
  private fd: number | undefined;
  private current: string | undefined;
  private size = 0;
  private nextN: number;
  private nextSeq = 0;
  private closed = false;
  private written = 0;
  private dropped = 0;
  private errors = 0;
  private lastError: string | undefined;
  private healthy = true;
  private readonly fs: LogFs;

  constructor(
    private readonly options: RequestLogOptions,
    fs: LogFs = nodeLogFs,
  ) {
    this.fs = fs;
    mkdirSync(options.dir, { recursive: true });
    const last = sortSegments(readdirSync(options.dir)).at(-1);
    this.nextN = last === undefined ? 0 : last.n + 1;
    this.openNext();
  }

  get bootId(): string {
    return this.options.bootId;
  }

  /** The segment being written, or undefined when the last attempt to open one failed. */
  get segment(): string | undefined {
    return this.current;
  }

  /** Writes one line and returns it with its boot ID and sequence number. Never throws on I/O. */
  write(line: UnsequencedLine): RequestLogLine {
    if (this.closed) throw new Error("request log is closed");
    const { ts, ...rest } = line;
    const full: RequestLogLine = { ts, boot_id: this.options.bootId, seq: this.nextSeq, ...rest };
    this.nextSeq += 1;
    const bytes = Buffer.from(`${JSON.stringify(full)}\n`, "utf8");
    if (this.fd !== undefined && this.size > 0 && this.size + bytes.length > this.options.maxBytes)
      this.rotate();
    // One retry on a fresh segment: a half-written line stays at the end of the abandoned one,
    // where readers drop it once the next segment exists.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.fd === undefined) this.openNext();
      const fd = this.fd;
      if (fd === undefined) continue;
      try {
        writeFully(this.fs, fd, bytes);
        this.size += bytes.length;
        this.written += 1;
        this.healthy = true;
        return full;
      } catch (error) {
        this.fail(error);
        this.closeCurrent(false);
      }
    }
    this.dropped += 1;
    return full;
  }

  health(): LogHealth {
    return {
      ok: this.healthy && this.fd !== undefined,
      segment: this.current,
      lines_written: this.written,
      lines_dropped: this.dropped,
      write_errors: this.errors,
      last_error: this.lastError,
    };
  }

  /** Flushes to disk and closes. Safe to call twice. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCurrent(true);
  }

  private fail(error: unknown): void {
    this.errors += 1;
    this.healthy = false;
    this.lastError = errorCode(error);
  }

  /** Finishes the full segment and starts the next one. */
  private rotate(): void {
    this.closeCurrent(true);
    this.openNext();
  }

  private closeCurrent(flush: boolean): void {
    const fd = this.fd;
    this.fd = undefined;
    if (fd === undefined) return;
    try {
      if (flush) this.fs.fsync(fd);
    } catch (error) {
      this.fail(error);
    }
    try {
      this.fs.close(fd);
    } catch (error) {
      this.fail(error);
    }
  }

  /** Creates the next segment, fsyncs the folder, then deletes segments past `maxFiles`. */
  private openNext(): void {
    if (this.nextN > MAX_SEGMENT_NUMBER) {
      this.fail(new Error("segment numbers used up"));
      return;
    }
    const name = segmentName(this.options.bootId, this.nextN);
    this.nextN += 1;
    try {
      this.fd = this.fs.open(join(this.options.dir, name));
    } catch (error) {
      this.fail(error);
      this.current = undefined;
      return;
    }
    this.current = name;
    this.size = 0;
    fsyncDir(this.options.dir);
    this.prune();
  }

  private prune(): void {
    try {
      const segments = sortSegments(readdirSync(this.options.dir));
      for (const old of segments.slice(0, Math.max(0, segments.length - this.options.maxFiles)))
        rmSync(join(this.options.dir, old.name), { force: true });
    } catch (error) {
      this.fail(error);
    }
  }
}
