import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { killGroup } from "./exec.js";

/** Whether a process with this PID is running. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether any process in the process group `pgid` is still running. */
export function groupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Who holds (or last held) a lock: the Night Watch process and the Tirion process group it ran. */
export interface LockOwner {
  readonly pid: number;
  /** Tirion's process group, once it started (Omega's LocalSandbox starts it as a group leader). */
  readonly pgid?: number;
  /** After this time a recorded group id is not trusted any more (the id may have been reused). */
  readonly pgidUntilMs?: number;
}

/** Reads a lock file: `{"pid":..,"pgid":..}`, or a bare PID as older versions wrote. Pure parsing. */
export function parseLockOwner(text: string): LockOwner | undefined {
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) return { pid: Number(trimmed) };
  try {
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) return undefined;
    return {
      pid: raw.pid,
      ...(typeof raw.pgid === "number" ? { pgid: raw.pgid } : {}),
      ...(typeof raw.pgidUntilMs === "number" ? { pgidUntilMs: raw.pgidUntilMs } : {}),
    };
  } catch {
    return undefined;
  }
}

export function readLockOwner(path: string): LockOwner | undefined {
  return existsSync(path) ? parseLockOwner(readFileSync(path, "utf8")) : undefined;
}

export interface Lock {
  /** The previous owner when the lock was taken over from a process that is gone. */
  readonly previous: LockOwner | undefined;
  /** Records Tirion's process group in the lock file, so a restart can find it. */
  recordGroup(pgid: number, untilMs: number): void;
  release(): void;
}

/**
 * One Tirion run per incident at a time, across processes and within one: a lock file holding the
 * owner's PID and, once Tirion started, its process group. A lock whose owner is gone (killed
 * mid-run) is taken over and its previous owner returned, so the caller can stop the Tirion group
 * it left running; a lock whose owner is alive, this process included, is refused (undefined).
 */
export function acquireLock(
  path: string,
  isAlive: (pid: number) => boolean = pidAlive,
): Lock | undefined {
  mkdirSync(dirname(path), { recursive: true });
  const mine = JSON.stringify({ pid: process.pid });
  let previous: LockOwner | undefined;
  try {
    writeFileSync(path, mine, { flag: "wx" });
  } catch {
    previous = readLockOwner(path);
    if (previous !== undefined && isAlive(previous.pid)) return undefined;
    writeFileSync(path, mine);
  }
  return {
    previous,
    recordGroup: (pgid, untilMs) => {
      writeFileSync(path, JSON.stringify({ pid: process.pid, pgid, pgidUntilMs: untilMs }));
    },
    release: () => {
      rmSync(path, { force: true });
    },
  };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stops a process group: SIGTERM, up to `graceMs` for it to go, then SIGKILL and up to 2 s more.
 * Returns whether the group is gone.
 */
export async function stopGroup(
  pgid: number,
  options: { graceMs?: number; alive?: (pgid: number) => boolean } = {},
): Promise<boolean> {
  const alive = options.alive ?? groupAlive;
  const waitGone = async (ms: number): Promise<boolean> => {
    for (let waited = 0; waited < ms; waited += 50) {
      if (!alive(pgid)) return true;
      await wait(50);
    }
    return !alive(pgid);
  };
  if (!alive(pgid)) return true;
  killGroup(pgid, "SIGTERM", true);
  if (await waitGone(options.graceMs ?? 5000)) return true;
  killGroup(pgid, "SIGKILL", true);
  return waitGone(2000);
}
