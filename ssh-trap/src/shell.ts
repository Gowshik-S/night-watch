/**
 * The fake shell: runs one typed line against the in-memory machine and returns what to print.
 * Every command is a lookup in a table of pure functions; nothing is ever executed, fetched or
 * written. Unknown commands get `bash: <cmd>: command not found`.
 */
import { cat, cd, grep, headTail, ls, pwd, splitFlags, wc } from "./file-commands.js";
import { parseLine, stripRedirects } from "./parse.js";
import * as pretend from "./pretend.js";
import {
  fail,
  ok,
  type CommandResult,
  type ShellContext,
  type ShellState,
} from "./shell-context.js";
import * as info from "./system-info.js";

type Command = (
  args: string[],
  state: ShellState,
  ctx: ShellContext,
  depth: number,
) => CommandResult;

/** Longest waits a whole line may add up to, whatever it holds. */
export const MAX_LINE_WAIT_MS = 6000;

function idLine(user: string): string {
  if (user === "root") return "uid=0(root) gid=0(root) groups=0(root)";
  if (user === "ubuntu")
    return "uid=1000(ubuntu) gid=1000(ubuntu) groups=1000(ubuntu),4(adm),24(cdrom),27(sudo),30(dip),105(lxd)";
  return `uid=1002(${user}) gid=1002(${user}) groups=1002(${user})`;
}

/** `$NAME` and `${NAME}` words replaced from the environment (whole words only). */
function expand(word: string, env: ReadonlyMap<string, string>): string {
  if (!word.startsWith("$")) return word;
  const name = word.startsWith("${") && word.endsWith("}") ? word.slice(2, -1) : word.slice(1);
  return env.get(name) ?? "";
}

function echo(args: string[], state: ShellState): CommandResult {
  const noNewline = args[0] === "-n";
  const words = (noNewline ? args.slice(1) : args).map((w) => expand(w, state.env));
  return ok(words.join(" "));
}

function history(state: ShellState): CommandResult {
  return ok(state.history.map((line, i) => `${String(i + 1).padStart(5)}  ${line}`).join("\n"));
}

function env(state: ShellState): CommandResult {
  return ok([...state.env].map(([k, v]) => `${k}=${v}`).join("\n"));
}

function sudo(args: string[], state: ShellState, ctx: ShellContext, depth: number): CommandResult {
  if (ctx.user !== "root") {
    return ctx.user === "ubuntu"
      ? fail(
          "sudo: a terminal is required to read the password; either use the -S option to read from standard input or configure an askpass helper\nsudo: a password is required",
        )
      : fail(`${ctx.user} is not in the sudoers file.`);
  }
  const rest = args.filter((a) => !a.startsWith("-"));
  return rest.length === 0 ? ok() : runWords(rest, state, ctx, depth + 1);
}

function which(args: string[]): CommandResult {
  const found = args.filter((a) => Object.hasOwn(COMMANDS, a)).map((a) => `/usr/bin/${a}`);
  return { output: found.join("\n"), code: found.length === args.length ? 0 : 1 };
}

/** `bash`, `sh`: `-c "..."` runs the text through this fake shell; a file is never run. */
function subShell(
  args: string[],
  state: ShellState,
  ctx: ShellContext,
  depth: number,
): CommandResult {
  const at = args.indexOf("-c");
  if (at >= 0) return depth >= 2 ? ok() : runLine(args[at + 1] ?? "", state, ctx, depth + 1);
  const file = args.find((a) => !a.startsWith("-"));
  return file === undefined ? ok() : pretend.runFile(file, state, ctx);
}

const COMMANDS: Readonly<Record<string, Command>> = {
  ls: (a, s, c) => ls(a, s, c),
  dir: (a, s, c) => ls(a, s, c),
  ll: (a, s, c) => ls(["-la", ...a], s, c),
  cd: (a, s, c) => cd(a, s, c),
  pwd: (_a, s) => pwd(s),
  cat: (a, s, c) => cat("cat", a, s, c),
  less: (a, s, c) => cat("less", a, s, c),
  more: (a, s, c) => cat("more", a, s, c),
  head: (a, s, c) => headTail("head", a, s, c),
  tail: (a, s, c) => headTail("tail", a, s, c),
  grep: (a, s, c) => grep(a, s, c),
  wc: (a, s, c) => wc(a, s, c),
  whoami: (_a, _s, c) => ok(c.user),
  id: (_a, _s, c) => ok(idLine(c.user)),
  uname: (a, _s, c) => ok(info.uname(splitFlags(a).flags, c.hostname)),
  hostname: (a, _s, c) => ok(a.includes("-I") ? `${info.PRIVATE_IP} ` : c.hostname),
  arch: () => ok("x86_64"),
  nproc: () => ok("2"),
  date: (_a, _s, c) => ok(info.unixDate(c.now())),
  ps: (a, _s, c) => ok(info.ps(a.length > 0, c.user)),
  top: () => fail("top: failed tty get"),
  w: (_a, _s, c) =>
    ok(info.w(c.now(), c.bootMs, { user: c.user, from: c.from, loginMs: c.loginMs })),
  who: (_a, _s, c) => ok(info.who({ user: c.user, from: c.from, loginMs: c.loginMs })),
  uptime: (_a, _s, c) => ok(info.uptime(c.now(), c.bootMs)),
  df: (a) => ok(info.df(splitFlags(a).flags.includes("h"))),
  free: (a) => ok(info.free(splitFlags(a).flags)),
  ip: (a) => (a.some((w) => w.startsWith("r")) ? ok(info.IP_ROUTE) : ok(info.IP_ADDR)),
  ifconfig: () => ok(info.IFCONFIG),
  history: (_a, s) => history(s),
  echo: (a, s) => echo(a, s),
  printf: (a, s) =>
    ok((a[0] ?? "").replaceAll("\\n", "\n") + (a.length > 1 ? echo(a.slice(1), s).output : "")),
  env: (_a, s) => env(s),
  printenv: (a, s) => (a[0] === undefined ? env(s) : ok(s.env.get(a[0]) ?? "")),
  export: (a, s) => {
    for (const pair of a) {
      const at = pair.indexOf("=");
      if (at > 0) s.env.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return ok();
  },
  unset: () => ok(),
  clear: () => ok("\u001b[H\u001b[2J"),
  true: () => ok(),
  false: () => fail(""),
  exit: () => ({ output: "", code: 0, exit: true }),
  logout: () => ({ output: "", code: 0, exit: true }),
  which: (a) => which(a),
  sudo: (a, s, c, d) => sudo(a, s, c, d),
  su: () => fail("Password: \nsu: Authentication failure"),
  wget: (a, _s, c) => pretend.wget(a, c.now()),
  curl: (a) => pretend.curl(a),
  scp: (a) => pretend.connectOut("scp", a),
  ssh: (a) => pretend.connectOut("ssh", a),
  nc: (a) => pretend.connectOut("nc", a),
  ncat: (a) => pretend.connectOut("ncat", a),
  netcat: (a) => pretend.connectOut("netcat", a),
  git: (a) => pretend.git(a),
  chmod: (a, s, c) => pretend.chmod("chmod", a, s, c),
  chown: (a, s, c) => pretend.chmod("chown", a, s, c),
  sh: (a, s, c, d) => subShell(a, s, c, d),
  bash: (a, s, c, d) => subShell(a, s, c, d),
  python3: (a, s, c) => pretend.interpreter("python3", a, s, c),
  perl: (a, s, c) => pretend.interpreter("perl", a, s, c),
  touch: (a, _s, c) => pretend.write("touch", a, c),
  mkdir: (a, _s, c) => pretend.write("mkdir", a, c),
  cp: (a, _s, c) => pretend.write("cp", a, c),
  mv: (a, _s, c) => pretend.write("mv", a, c),
  tee: (a, _s, c) => pretend.write("tee", a, c),
  dd: (a, _s, c) => pretend.write("dd", a, c),
  ln: (a, _s, c) => pretend.write("ln", a, c),
  useradd: () => fail("useradd: cannot lock /etc/passwd; try again later.", 1),
  usermod: () => fail("usermod: cannot lock /etc/passwd; try again later.", 1),
  passwd: () =>
    fail("passwd: Authentication token manipulation error\npasswd: password unchanged", 10),
  rm: (a, s, c) => pretend.rm(a, s, c),
  kill: (a) => fail(`bash: kill: (${a.at(-1) ?? ""}) - No such process`),
  pkill: () => fail(""),
  killall: (a) => fail(`${a.at(-1) ?? ""}: no process found`),
  crontab: (a, _s, c) =>
    a.includes("-l")
      ? fail(`no crontab for ${c.user}`)
      : fail("crontab: cannot open temp file: No space left on device"),
  apt: (_a, _s, c) => pretend.apt(c),
  "apt-get": (_a, _s, c) => pretend.apt(c),
  systemctl: (a, _s, c) => pretend.systemctl(a, c),
  service: (a, _s, c) => pretend.systemctl(["status", a[0] ?? ""], c),
  nano: () => fail("Error opening terminal: unknown."),
  vi: () => fail("E558: Terminal entry not found in terminfo"),
  vim: () => fail("E558: Terminal entry not found in terminfo"),
  last: (_a, _s, c) =>
    ok(
      `${c.user.padEnd(8)} pts/0        ${c.from.padEnd(16)} still logged in\n\nwtmp begins Fri Nov 15 22:58:41 2026`,
    ),
  lastlog: () =>
    ok(
      "Username         Port     From             Latest\nroot             pts/0    10.0.4.17        Sat Dec 21 09:14:22 +0000 2026",
    ),
};

/** Folders whose programs run by full path, e.g. `/usr/bin/wget` runs the fake `wget`. */
const BIN_DIRS = new Set(["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/local/bin"]);

/** The command a first word names: a known program inside a bin folder by its base name. */
function commandName(first: string): string {
  const at = first.lastIndexOf("/");
  if (at < 0) return first;
  const base = first.slice(at + 1);
  return BIN_DIRS.has(first.slice(0, at)) && Object.hasOwn(COMMANDS, base) ? base : first;
}

/** Runs one command's words (the first stage of a pipeline). */
function runWords(
  words: string[],
  state: ShellState,
  ctx: ShellContext,
  depth: number,
): CommandResult {
  const [first = "", ...args] = words;
  // An assignment such as `FOO=bar` on its own changes the environment and prints nothing.
  if (first.includes("=") && !first.startsWith("=") && args.length === 0) return ok();
  const name = commandName(first);
  if (Object.hasOwn(COMMANDS, name)) return COMMANDS[name]?.(args, state, ctx, depth) ?? ok();
  if (first.includes("/")) return pretend.runFile(first, state, ctx);
  return fail(`bash: ${first}: command not found`, 127);
}

/** One pipeline: the first stage's output, unless a later stage is not a known command. */
function runPipeline(
  stages: readonly (readonly string[])[],
  state: ShellState,
  ctx: ShellContext,
  depth: number,
): CommandResult {
  const [first, ...later] = stages;
  if (first === undefined) return ok();
  const { words, target } = stripRedirects(first);
  if (words.length === 0) return ok();
  const missing = later
    .map((stage) => stage[0] ?? "")
    .filter((name) => !Object.hasOwn(COMMANDS, name));
  if (missing.length > 0)
    return fail(missing.map((name) => `bash: ${name}: command not found`).join("\n"), 127);
  if (target !== undefined && target !== "/dev/null") return pretend.redirectError(target, ctx);
  const result = runWords(words, state, ctx, depth);
  return target === "/dev/null" ? { ...result, output: "" } : result;
}

/**
 * Runs one typed line: its commands in order, honouring `&&` and `||`. Returns the joined output,
 * the last exit code, whether the session should end, and how long to wait before printing.
 */
export function runLine(
  line: string,
  state: ShellState,
  ctx: ShellContext,
  depth = 0,
): CommandResult {
  const outputs: string[] = [];
  let code = 0;
  let waitMs = 0;
  for (const command of parseLine(line)) {
    if (command.joiner === "&&" && code !== 0) continue;
    if (command.joiner === "||" && code === 0) continue;
    const result = runPipeline(command.stages, state, ctx, depth);
    if (result.output !== "") outputs.push(result.output);
    code = result.code;
    waitMs += result.waitMs ?? 0;
    if (result.exit === true)
      return {
        output: outputs.join("\n"),
        code,
        exit: true,
        waitMs: Math.min(waitMs, MAX_LINE_WAIT_MS),
      };
  }
  return { output: outputs.join("\n"), code, waitMs: Math.min(waitMs, MAX_LINE_WAIT_MS) };
}
