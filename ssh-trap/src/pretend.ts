/**
 * Commands that would change the machine or reach the network (wget, curl, scp, git clone, chmod,
 * running scripts, python, package installs, writes). They pretend to run and fail plausibly, after
 * a short wait where a real one would time out. NOTHING here fetches, writes or executes anything:
 * every function only builds the text to print. Pure.
 */
import { isIP } from "node:net";
import { splitFlags } from "./file-commands.js";
import {
  canRead,
  fail,
  ok,
  pathOf,
  type CommandResult,
  type ShellContext,
  type ShellState,
} from "./shell-context.js";

/** A pretend network timeout and a pretend failed name lookup, in milliseconds. */
export const TIMEOUT_WAIT_MS = 3000;
export const DNS_WAIT_MS = 1200;

/** The host part of a URL or `host:path` argument, without credentials or port. */
export function hostOf(target: string): string {
  try {
    if (target.includes("://")) return new URL(target).hostname.replace(/^\[|\]$/g, "");
  } catch {
    // Not a URL: fall through to the plain split.
  }
  const afterAt = target.includes("@") ? target.slice(target.lastIndexOf("@") + 1) : target;
  const host = afterAt.split("/")[0]?.split(":")[0] ?? "";
  return host === "" ? target : host;
}

const firstOperand = (args: readonly string[]): string | undefined =>
  args.find((arg) => !arg.startsWith("-"));

export function wget(args: readonly string[], nowMs: number): CommandResult {
  const url = firstOperand(args);
  if (url === undefined) return fail("wget: missing URL\nUsage: wget [OPTION]... [URL]...", 1);
  const host = hostOf(url);
  const iso = new Date(nowMs).toISOString();
  const stamp = `--${iso.slice(0, 10)} ${iso.slice(11, 19)}--`;
  if (isIP(host) !== 0)
    return {
      output: `${stamp}  ${url}\nConnecting to ${host}:80... failed: Connection timed out.\nRetrying.`,
      code: 4,
      waitMs: TIMEOUT_WAIT_MS,
    };
  return {
    output: `${stamp}  ${url}\nResolving ${host} (${host})... failed: Temporary failure in name resolution.\nwget: unable to resolve host address '${host}'`,
    code: 4,
    waitMs: DNS_WAIT_MS,
  };
}

export function curl(args: readonly string[]): CommandResult {
  const url = firstOperand(args);
  if (url === undefined)
    return fail("curl: try 'curl --help' or 'curl --manual' for more information", 2);
  const host = hostOf(url);
  if (isIP(host) !== 0)
    return {
      output: `curl: (28) Failed to connect to ${host} port 80 after 3001 ms: Timeout was reached`,
      code: 28,
      waitMs: TIMEOUT_WAIT_MS,
    };
  return { output: `curl: (6) Could not resolve host: ${host}`, code: 6, waitMs: DNS_WAIT_MS };
}

/** ssh, scp, nc: connecting out always times out. */
export function connectOut(name: string, args: readonly string[]): CommandResult {
  const remote =
    name === "scp" ? args.find((a) => a.includes(":") && !a.startsWith("-")) : firstOperand(args);
  if (remote === undefined) return fail(`usage: ${name} [options] destination`, 1);
  const host = hostOf(remote);
  const port = name === "nc" || name === "ncat" || name === "netcat" ? (args.at(-1) ?? "80") : "22";
  const text =
    name === "nc" || name === "ncat" || name === "netcat"
      ? `nc: connect to ${host} port ${port} (tcp) failed: Connection timed out`
      : `ssh: connect to host ${host} port 22: Connection timed out`;
  return {
    output: name === "scp" ? `${text}\nscp: Connection closed` : text,
    code: 1,
    waitMs: TIMEOUT_WAIT_MS,
  };
}

export function git(args: readonly string[]): CommandResult {
  if (args[0] !== "clone")
    return fail("fatal: not a git repository (or any of the parent directories): .git", 128);
  const url = firstOperand(args.slice(1));
  if (url === undefined) return fail("fatal: You must specify a repository to clone.", 129);
  const name = (url.split("/").at(-1) ?? "repo").replace(/\.git$/, "") || "repo";
  return {
    output: `Cloning into '${name}'...\nfatal: unable to access '${url}/': Could not resolve host: ${hostOf(url)}`,
    code: 128,
    waitMs: DNS_WAIT_MS,
  };
}

/** chmod and chown: nothing changes, but they answer as if it did (or say why not). */
export function chmod(
  name: string,
  args: readonly string[],
  state: ShellState,
  ctx: ShellContext,
): CommandResult {
  const { rest } = splitFlags(args);
  const files = rest.slice(1);
  if (files.length === 0) return fail(`${name}: missing operand`);
  const errors: string[] = [];
  for (const target of files) {
    const node = ctx.fs.get(pathOf(target, state, ctx));
    if (node === undefined)
      errors.push(`${name}: cannot access '${target}': No such file or directory`);
    else if (ctx.user !== "root" && node.owner !== ctx.user)
      errors.push(
        `${name}: changing ${name === "chmod" ? "permissions" : "ownership"} of '${target}': Operation not permitted`,
      );
  }
  return { output: errors.join("\n"), code: errors.length > 0 ? 1 : 0 };
}

/** Running a file: `./x`, `sh x`, `bash x`. Never runs anything. */
export function runFile(
  target: string,
  state: ShellState,
  ctx: ShellContext,
  shown = target,
): CommandResult {
  const node = ctx.fs.get(pathOf(target, state, ctx));
  if (node === undefined) return fail(`bash: ${shown}: No such file or directory`, 127);
  if (node.kind === "dir") return fail(`bash: ${shown}: Is a directory`, 126);
  return fail(`bash: ${shown}: Permission denied`, 126);
}

/** python3, perl, php, node: a script file is missing; inline code "runs" and gets killed. */
export function interpreter(
  name: string,
  args: readonly string[],
  state: ShellState,
  ctx: ShellContext,
): CommandResult {
  if (args.some((arg) => arg === "-c" || arg === "-e" || arg === "-r"))
    return { output: "Killed", code: 137, waitMs: TIMEOUT_WAIT_MS };
  const file = firstOperand(args);
  if (file === undefined) return ok();
  const node = ctx.fs.get(pathOf(file, state, ctx));
  if (node === undefined)
    return fail(
      name.startsWith("python")
        ? `${name}: can't open file '${pathOf(file, state, ctx)}': [Errno 2] No such file or directory`
        : `Can't open ${name} script "${file}": No such file or directory`,
      2,
    );
  if (!canRead(node, ctx.user)) return fail(`${name}: ${file}: Permission denied`, 2);
  return { output: "Segmentation fault (core dumped)", code: 139, waitMs: 400 };
}

const WRITE_VERBS: Readonly<Record<string, (target: string) => string>> = {
  touch: (t) => `touch: cannot touch '${t}'`,
  mkdir: (t) => `mkdir: cannot create directory '${t}'`,
  cp: (t) => `cp: error writing '${t}'`,
  mv: (t) => `mv: cannot move to '${t}'`,
  tee: (t) => `tee: ${t}`,
  dd: (t) => `dd: failed to open '${t}'`,
  ln: (t) => `ln: failed to create symbolic link '${t}'`,
};

/** Commands that write: the disk is full (root) or the user lacks permission. */
export function write(name: string, args: readonly string[], ctx: ShellContext): CommandResult {
  const { rest } = splitFlags(args);
  const target = rest.at(-1) ?? "";
  const why = ctx.user === "root" ? "No space left on device" : "Permission denied";
  const verb = WRITE_VERBS[name];
  return fail(verb === undefined ? `${name}: ${why}` : `${verb(target)}: ${why}`);
}

export function rm(args: readonly string[], state: ShellState, ctx: ShellContext): CommandResult {
  const { flags, rest } = splitFlags(args);
  const errors: string[] = [];
  for (const target of rest) {
    const exists = ctx.fs.has(pathOf(target, state, ctx));
    if (!exists && flags.includes("f")) continue;
    errors.push(
      exists
        ? `rm: cannot remove '${target}': Operation not permitted`
        : `rm: cannot remove '${target}': No such file or directory`,
    );
  }
  if (rest.length === 0) errors.push("rm: missing operand");
  return { output: errors.join("\n"), code: errors.length > 0 ? 1 : 0 };
}

/** A redirect to a file: `echo x > /tmp/y` fails to open the file. */
export function redirectError(target: string, ctx: ShellContext): CommandResult {
  return fail(
    `bash: ${target}: ${ctx.user === "root" ? "No space left on device" : "Permission denied"}`,
  );
}

export function apt(ctx: ShellContext): CommandResult {
  if (ctx.user !== "root")
    return fail(
      "E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)\nE: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), are you root?",
      100,
    );
  return fail(
    "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1342 (unattended-upgr)\nE: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?",
    100,
  );
}

const SERVICES: Readonly<Record<string, string>> = {
  nginx: "A high performance web server and a reverse proxy server",
  ssh: "OpenBSD Secure Shell server",
  lantern: "Lantern web app",
  mysql: "MySQL Community Server",
  cron: "Regular background program processing daemon",
};

/** `systemctl status <unit>` for the few units the machine has; anything else needs root's bus. */
export function systemctl(args: readonly string[], ctx: ShellContext): CommandResult {
  const { rest } = splitFlags(args);
  const [verb, unitArg] = rest;
  const unit = (unitArg ?? "").replace(/\.service$/, "");
  if (verb !== "status")
    return ctx.user === "root"
      ? fail(`Failed to ${verb ?? "run"} ${unit}.service: Access denied`)
      : fail("Failed to connect to bus: Permission denied");
  const description = SERVICES[unit];
  if (description === undefined) return fail(`Unit ${unit}.service could not be found.`, 4);
  return ok(
    [
      `● ${unit}.service - ${description}`,
      `     Loaded: loaded (/usr/lib/systemd/system/${unit}.service; enabled; preset: enabled)`,
      "     Active: active (running) since Fri 2026-11-15 22:58:41 UTC; 1 month 6 days ago",
      "   Main PID: 731",
      "      Tasks: 3 (limit: 4613)",
    ].join("\n"),
  );
}
