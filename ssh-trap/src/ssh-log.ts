import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_SEGMENT_NUMBER,
  sortSshSegments,
  sshSegmentName,
  type SshLogLine,
} from "@night-watch/shared";
import { fsyncDir } from "./atomic.js";

/** A line without the fields the log adds itself (`boot_id`, `seq`). */
type Unsequenced<T> = T extends unknown ? Omit<T, "boot_id" | "seq"> : never;
export type SshLogEntry = Unsequenced<SshLogLine>;

export interface SshLogHealth {
  readonly ok: boolean;
  readonly segment: string | undefined;
  readonly lines_written: number;
  readonly lines_dropped: number;
}

/**
 * The decoy's log: one JSON line per event in `ssh-<boot_id>-<n>.jsonl` segments, never renamed. A
 * segment that reaches `maxBytes` is fsynced and closed and the next one started; only the newest
 * `maxFiles` segments are kept, so the folder never grows past `maxBytes * maxFiles`. Writes are
 * synchronous (lines never interleave) and never throw: a failed write is counted and the next
 * line starts a fresh segment.
 */
export class SshLog {
  private fd: number | undefined;
  private current: string | undefined;
  private size = 0;
  private nextN: number;
  private seq = 0;
  private written = 0;
  private dropped = 0;
  private healthy = true;
  private closed = false;

  constructor(
    private readonly dir: string,
    readonly bootId: string,
    private readonly maxBytes: number,
    private readonly maxFiles: number,
  ) {
    mkdirSync(dir, { recursive: true });
    const last = sortSshSegments(readdirSync(dir)).at(-1);
    this.nextN = last === undefined ? 0 : last.n + 1;
  }

  write(entry: SshLogEntry): void {
    if (this.closed) return;
    const line = { ...entry, boot_id: this.bootId, seq: this.seq };
    this.seq += 1;
    const bytes = Buffer.from(`${JSON.stringify(line)}\n`, "utf8");
    if (this.fd !== undefined && this.size > 0 && this.size + bytes.length > this.maxBytes)
      this.finish();
    try {
      const fd = this.fd ?? this.open();
      writeSync(fd, bytes);
      this.size += bytes.length;
      this.written += 1;
      this.healthy = true;
    } catch {
      this.dropped += 1;
      this.healthy = false;
      this.finish();
    }
  }

  health(): SshLogHealth {
    return {
      ok: this.healthy,
      segment: this.current,
      lines_written: this.written,
      lines_dropped: this.dropped,
    };
  }

  /** Flushes and closes. Safe to call twice. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.finish();
  }

  private open(): number {
    if (this.nextN > MAX_SEGMENT_NUMBER) throw new Error("segment numbers used up");
    const name = sshSegmentName(this.bootId, this.nextN);
    this.nextN += 1;
    const fd = openSync(join(this.dir, name), "a", 0o640);
    this.fd = fd;
    this.current = name;
    this.size = 0;
    fsyncDir(this.dir);
    this.prune();
    return fd;
  }

  private finish(): void {
    const fd = this.fd;
    this.fd = undefined;
    if (fd === undefined) return;
    try {
      fsyncSync(fd);
    } catch {
      this.healthy = false;
    }
    try {
      closeSync(fd);
    } catch {
      this.healthy = false;
    }
  }

  private prune(): void {
    try {
      const segments = sortSshSegments(readdirSync(this.dir));
      for (const old of segments.slice(0, Math.max(0, segments.length - this.maxFiles)))
        rmSync(join(this.dir, old.name), { force: true });
    } catch {
      this.healthy = false;
    }
  }
}
