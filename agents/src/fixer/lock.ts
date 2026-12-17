import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Whether a process with this PID is running. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One Tirion run per incident at a time, across processes and within one: a lock file holding the
 * owner's PID. A lock whose owner is gone (killed mid-run) is taken over; a lock whose owner is
 * alive, this process included, is refused. Returns a release function, or undefined when refused.
 */
export function acquireLock(
  path: string,
  isAlive: (pid: number) => boolean = pidAlive,
): (() => void) | undefined {
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, String(process.pid), { flag: "wx" });
  } catch {
    const owner = Number(readFileSync(path, "utf8").trim());
    if (Number.isInteger(owner) && owner > 0 && isAlive(owner)) return undefined;
    writeFileSync(path, String(process.pid));
  }
  return () => {
    rmSync(path, { force: true });
  };
}
