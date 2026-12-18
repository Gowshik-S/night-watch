import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killGroup } from "./exec.js";

export interface TempShop {
  readonly url: string;
  close(): Promise<void>;
}

/** Starts a demo shop from a worktree's code; the Judge replays traffic against it. */
export type ShopLauncher = (worktree: string) => Promise<TempShop>;

/** The public URL in the shop's start-up log ("Server listening at http://127.0.0.1:PORT"). */
export function listeningUrl(text: string): string | undefined {
  return /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(text)?.[1];
}

/** Why a shop that never listened stopped, with the end of what it printed. Pure. */
export function startFailure(message: string, output: string, maxChars = 1000): string {
  const printed = output.trim();
  return `${message}: ${printed === "" ? "(no output)" : printed.slice(-maxChars)}`;
}

/** How a process ended, from its exit code or signal. Pure. */
export function exitDescription(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== null) return `signal ${signal}`;
  return `code ${String(code)}`;
}

/**
 * Starts the worktree's built demo shop (`demo-shop/dist/main.js`, built by the Judge's build check)
 * on 127.0.0.1 port 0, with its request log in a temporary folder and the internal API off. The
 * shop runs in its own process group; `close()` sends it SIGTERM, SIGKILL after `graceMs`, and
 * resolves when it exited or 2 s after that at the latest.
 */
export function builtShopLauncher(startTimeoutMs = 20_000, graceMs = 3000): ShopLauncher {
  return (worktree) =>
    new Promise((resolve, reject) => {
      const logDir = mkdtempSync(join(tmpdir(), "nw-judge-shop-"));
      const child = spawn(process.execPath, [join(worktree, "demo-shop", "dist", "main.js")], {
        cwd: worktree,
        env: {
          PATH: process.env.PATH ?? "",
          PORT: "0",
          HOST: "127.0.0.1",
          NW_LOG_DIR: logDir,
          LOG_LEVEL: "info",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      let output = "";
      let settled = false;
      const cleanup = (): void => {
        rmSync(logDir, { recursive: true, force: true });
      };
      const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> =>
        (closing ??= new Promise((done) => {
          const timers: NodeJS.Timeout[] = [];
          const finish = (): void => {
            for (const t of timers) clearTimeout(t);
            // Whatever the shop started goes with it.
            killGroup(child.pid, "SIGKILL", true);
            cleanup();
            done();
          };
          if (exited()) {
            finish();
            return;
          }
          child.once("exit", finish);
          killGroup(child.pid, "SIGTERM");
          timers.push(
            setTimeout(() => {
              killGroup(child.pid, "SIGKILL");
            }, graceMs),
            setTimeout(finish, graceMs + 2000),
          );
        }));
      const fail = (message: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killGroup(child.pid, "SIGKILL");
        cleanup();
        reject(new Error(startFailure(message, output)));
      };
      const timer = setTimeout(() => {
        fail("the demo shop did not start in time");
      }, startTimeoutMs);
      const onData = (chunk: Buffer): void => {
        output += chunk.toString("utf8");
        const url = listeningUrl(output);
        if (url === undefined || settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ url, close });
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.once("exit", (code, signal) => {
        fail(`the demo shop exited with ${exitDescription(code, signal)} before it listened`);
      });
      child.once("error", (error) => {
        fail(`the demo shop could not be started: ${error.message}`);
      });
    });
}
