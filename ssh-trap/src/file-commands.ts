/** The read-only file commands of the fake shell: ls, cd, pwd, cat and friends. Pure. */
import type { FakeNode } from "./fake-fs.js";
import {
  canEnter,
  canRead,
  fail,
  listDir,
  ok,
  pathOf,
  type CommandResult,
  type ShellContext,
  type ShellState,
} from "./shell-context.js";

const GROUP_OF: Readonly<Record<string, string>> = { syslog: "adm" };

/** The flag letters (`-la` gives `la`) and the other arguments. */
export function splitFlags(args: readonly string[]): { flags: string; rest: string[] } {
  let flags = "";
  const rest: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("-") && arg.length > 1) flags += arg.slice(1);
    else rest.push(arg);
  }
  return { flags, rest };
}

function sizeOf(node: FakeNode): number {
  return node.kind === "file" ? Buffer.byteLength(node.content) : 4096;
}

function longLine(name: string, node: FakeNode): string {
  const group = GROUP_OF[node.owner] ?? node.owner;
  const links = node.kind === "dir" ? "2" : "1";
  return `${node.mode} ${links} ${node.owner.padEnd(8)} ${group.padEnd(8)} ${String(sizeOf(node)).padStart(5)} Dec 21 09:14 ${name}`;
}

export function ls(args: readonly string[], state: ShellState, ctx: ShellContext): CommandResult {
  const { flags, rest } = splitFlags(args);
  const long = flags.includes("l");
  const all = flags.includes("a");
  const targets = rest.length === 0 ? ["."] : rest;
  const blocks: string[] = [];
  let code = 0;
  for (const target of targets) {
    const path = pathOf(target, state, ctx);
    const node = ctx.fs.get(path);
    if (node === undefined) {
      blocks.push(`ls: cannot access '${target}': No such file or directory`);
      code = 2;
      continue;
    }
    if (node.kind === "file") {
      blocks.push(long ? longLine(target, node) : target);
      continue;
    }
    if (!canRead(node, ctx.user)) {
      blocks.push(`ls: cannot open directory '${target}': Permission denied`);
      code = 2;
      continue;
    }
    const names = listDir(ctx.fs, path).filter((name) => all || !name.startsWith("."));
    const shown = all ? [".", "..", ...names] : names;
    const header = targets.length > 1 ? `${target}:\n` : "";
    if (!long) {
      blocks.push(header + shown.join("  "));
      continue;
    }
    const lines = shown.map((name) => {
      const child =
        name === "." || name === ".." ? node : ctx.fs.get(`${path === "/" ? "" : path}/${name}`);
      return child === undefined ? name : longLine(name, child);
    });
    blocks.push(`${header}total ${String(shown.length * 4)}\n${lines.join("\n")}`);
  }
  return { output: blocks.filter((b) => b !== "").join("\n"), code };
}

export function cd(args: readonly string[], state: ShellState, ctx: ShellContext): CommandResult {
  const target = args[0] ?? "~";
  if (target === "-") return ok(state.cwd);
  const path = pathOf(target, state, ctx);
  const node = ctx.fs.get(path);
  if (node === undefined) return fail(`bash: cd: ${target}: No such file or directory`);
  if (node.kind !== "dir") return fail(`bash: cd: ${target}: Not a directory`);
  if (!canEnter(node, ctx.user)) return fail(`bash: cd: ${target}: Permission denied`);
  state.cwd = path;
  state.env.set("PWD", path);
  return ok();
}

/** Reads one file for cat-like commands, or the error line. */
export function readFile(
  name: string,
  target: string,
  state: ShellState,
  ctx: ShellContext,
): { content: string } | { error: string } {
  const node = ctx.fs.get(pathOf(target, state, ctx));
  if (node === undefined) return { error: `${name}: ${target}: No such file or directory` };
  if (node.kind === "dir") return { error: `${name}: ${target}: Is a directory` };
  if (!canRead(node, ctx.user)) return { error: `${name}: ${target}: Permission denied` };
  return { content: node.content };
}

const withoutTrailingNewline = (text: string): string =>
  text.endsWith("\n") ? text.slice(0, -1) : text;

/** cat, less, more: the files one after another. */
export function cat(
  name: string,
  args: readonly string[],
  state: ShellState,
  ctx: ShellContext,
): CommandResult {
  const { rest } = splitFlags(args);
  const parts: string[] = [];
  let code = 0;
  for (const target of rest) {
    const read = readFile(name, target, state, ctx);
    if ("error" in read) {
      parts.push(read.error);
      code = 1;
    } else parts.push(withoutTrailingNewline(read.content));
  }
  return { output: parts.join("\n"), code };
}

/** head and tail: the first or last 10 lines (or `-n N`). */
export function headTail(
  name: "head" | "tail",
  args: readonly string[],
  state: ShellState,
  ctx: ShellContext,
): CommandResult {
  let count = 10;
  const files: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "-n") {
      count = Number(args[i + 1] ?? "10");
      i += 1;
    } else if (arg.startsWith("-") && Number.isInteger(Number(arg.slice(1))))
      count = Number(arg.slice(1));
    else if (!arg.startsWith("-")) files.push(arg);
  }
  const safe = Number.isInteger(count) && count >= 0 ? Math.min(count, 1000) : 10;
  const parts: string[] = [];
  let code = 0;
  for (const target of files) {
    const read = readFile(name, target, state, ctx);
    if ("error" in read) {
      parts.push(read.error);
      code = 1;
      continue;
    }
    const lines = withoutTrailingNewline(read.content).split("\n");
    parts.push(
      (name === "head" ? lines.slice(0, safe) : lines.slice(-safe || lines.length)).join("\n"),
    );
  }
  return { output: parts.join("\n"), code };
}

/** grep with a fixed string (never a regular expression) over the named files. */
export function grep(args: readonly string[], state: ShellState, ctx: ShellContext): CommandResult {
  const { flags, rest } = splitFlags(args);
  const [needle, ...files] = rest;
  if (needle === undefined) return fail("Usage: grep [OPTION]... PATTERNS [FILE]...", 2);
  const ignoreCase = flags.includes("i");
  const want = ignoreCase ? needle.toLowerCase() : needle;
  const found: string[] = [];
  let code = 1;
  for (const target of files) {
    const read = readFile("grep", target, state, ctx);
    if ("error" in read) {
      found.push(read.error);
      code = 2;
      continue;
    }
    for (const line of read.content.split("\n")) {
      const hay = ignoreCase ? line.toLowerCase() : line;
      if (!hay.includes(want)) continue;
      found.push(files.length > 1 ? `${target}:${line}` : line);
      if (code === 1) code = 0;
    }
  }
  return { output: found.join("\n"), code };
}

/** wc: lines, words and bytes of each file. */
export function wc(args: readonly string[], state: ShellState, ctx: ShellContext): CommandResult {
  const { flags, rest } = splitFlags(args);
  const lines: string[] = [];
  let code = 0;
  for (const target of rest) {
    const read = readFile("wc", target, state, ctx);
    if ("error" in read) {
      lines.push(read.error);
      code = 1;
      continue;
    }
    const lineCount = read.content.split("\n").length - 1;
    const words = read.content.split(/\s+/).filter((w) => w !== "").length;
    const bytes = Buffer.byteLength(read.content);
    lines.push(
      flags.includes("l")
        ? `${String(lineCount)} ${target}`
        : `${String(lineCount).padStart(3)} ${String(words).padStart(4)} ${String(bytes).padStart(4)} ${target}`,
    );
  }
  return { output: lines.join("\n"), code };
}

export function pwd(state: ShellState): CommandResult {
  return ok(state.cwd);
}
