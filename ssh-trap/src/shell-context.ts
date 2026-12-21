import { listDir, resolvePath, type FakeDir, type FakeNode } from "./fake-fs.js";

/** What a fake shell knows about its session. Never changes during the session. */
export interface ShellContext {
  readonly hostname: string;
  readonly user: string;
  readonly fs: ReadonlyMap<string, FakeNode>;
  readonly now: () => number;
  /** When the fake machine booted (for uptime and w). */
  readonly bootMs: number;
  readonly loginMs: number;
  /** The client's own address, as `w` and `who` show it back to them. */
  readonly from: string;
}

/** What changes during a session: the folder, the history and the environment. */
export interface ShellState {
  cwd: string;
  readonly history: string[];
  readonly env: Map<string, string>;
}

/** What one command prints, and whether the session should end. */
export interface CommandResult {
  readonly output: string;
  readonly code: number;
  /** `exit` or `logout` was typed. */
  readonly exit?: boolean;
  /** How long to wait before printing (a pretend download timing out). */
  readonly waitMs?: number;
}

export const ok = (output = ""): CommandResult => ({ output, code: 0 });
export const fail = (output: string, code = 1): CommandResult => ({ output, code });

export function homeOf(user: string): string {
  return user === "root" ? "/root" : `/home/${user}`;
}

/** The tree with the user's home folder added when it isn't in it. */
export function fsForUser(
  base: ReadonlyMap<string, FakeNode>,
  user: string,
): ReadonlyMap<string, FakeNode> {
  const home = homeOf(user);
  if (base.has(home)) return base;
  const fs = new Map(base);
  const dir: FakeDir = { kind: "dir", mode: "drwxr-x---", owner: user };
  fs.set(home, dir);
  return fs;
}

/** The user's first shell state: in their home folder, with the root history preloaded. */
export function newShellState(ctx: ShellContext): ShellState {
  const home = homeOf(ctx.user);
  const historyFile = ctx.fs.get(`${home}/.bash_history`);
  const history =
    historyFile?.kind === "file" ? historyFile.content.split("\n").filter((l) => l !== "") : [];
  return {
    cwd: home,
    history,
    env: new Map([
      ["SHELL", "/bin/bash"],
      ["PWD", home],
      ["LOGNAME", ctx.user],
      ["HOME", home],
      ["LANG", "C.UTF-8"],
      ["TERM", "xterm-256color"],
      ["USER", ctx.user],
      ["SHLVL", "1"],
      ["PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games"],
      ["MAIL", `/var/mail/${ctx.user}`],
      ["SSH_TTY", "/dev/pts/0"],
      ["_", "/usr/bin/env"],
    ]),
  };
}

/** Whether `user` may read a node (owner, root, or the others-read bit). */
export function canRead(node: FakeNode, user: string): boolean {
  return user === "root" || node.owner === user || node.mode[7] === "r";
}

/** Whether `user` may enter a folder (owner, root, or the others-execute bit). */
export function canEnter(node: FakeNode, user: string): boolean {
  return user === "root" || node.owner === user || node.mode[9] === "x" || node.mode[9] === "t";
}

/** A path resolved against the shell's folder and home. */
export function pathOf(arg: string, state: ShellState, ctx: ShellContext): string {
  return resolvePath(arg, state.cwd, homeOf(ctx.user));
}

/** The prompt, `root@web-prod-01:~# ` or `ubuntu@web-prod-01:/var/www$ `. */
export function prompt(state: ShellState, ctx: ShellContext): string {
  const home = homeOf(ctx.user);
  let where = state.cwd;
  if (where === home) where = "~";
  else if (where.startsWith(`${home}/`)) where = `~${where.slice(home.length)}`;
  return `${ctx.user}@${ctx.hostname}:${where}${ctx.user === "root" ? "#" : "$"} `;
}

export { listDir };
