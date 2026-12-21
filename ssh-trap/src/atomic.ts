import { closeSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/** fsyncs a folder so a new or renamed entry survives a power cut (best effort). */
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
 * Writes a whole file so a reader (or a restart after a crash) sees either the old contents or the
 * new ones, never half: write a temporary file, fsync it, rename it over the old one, fsync the folder.
 */
export function writeFileAtomic(path: string, contents: string, mode = 0o600): void {
  const temporary = `${path}.tmp-${String(process.pid)}`;
  const fd = openSync(temporary, "w", mode);
  try {
    writeSync(fd, contents);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
  fsyncDir(dirname(path));
}
