import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, normalize } from "node:path";

/**
 * The fixed system directories every child PATH starts from. On the supported hosts (the Docker
 * image, Linux CI runners, macOS) they are absolute and owned by root.
 */
export const SYSTEM_BIN_DIRS: readonly string[] = [
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/local/sbin",
  "/usr/sbin",
  "/sbin",
];

/** What `trustedDir` needs to know about a directory, or undefined when it does not exist. */
export interface DirInfo {
  readonly isDirectory: boolean;
  readonly mode: number;
}

export type StatDir = (dir: string) => DirInfo | undefined;
export type IsExecutable = (file: string) => boolean;

export const statDir: StatDir = (dir) => {
  try {
    const stat = statSync(dir);
    return { isDirectory: stat.isDirectory(), mode: stat.mode };
  } catch {
    return undefined;
  }
};

/**
 * True for an executable regular file whose real location (after symlinks) is also in a directory
 * not everyone can write to, so a link cannot lead to a program anyone could replace.
 */
export const isExecutableFile: IsExecutable = (file) => {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return trustedDir(dirname(realpathSync(file)));
  } catch {
    return false;
  }
};

const WORLD_WRITABLE = 0o002;

/**
 * True for a directory a program may come from: an absolute, normalised path of a real directory
 * that not everyone can write to (a world-writable one would let anyone plant a `git`).
 */
export function trustedDir(dir: string, stat: StatDir = statDir): boolean {
  if (dir === "" || !isAbsolute(dir) || normalize(dir) !== dir) return false;
  const info = stat(dir);
  return info?.isDirectory === true && (info.mode & WORLD_WRITABLE) === 0;
}

/** The trusted entries of a PATH value, in order, without repeats. Relative entries are dropped. */
export function trustedDirs(path: string | undefined, stat: StatDir = statDir): string[] {
  const entries = (path ?? "").split(delimiter).filter((dir) => trustedDir(dir, stat));
  return [...new Set(entries)];
}

/** A plain program name (`git`), never a path or anything a shell would read. */
const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The absolute path of `name` in the first of `dirs` that holds it as an executable file. */
export function findBinary(
  name: string,
  dirs: readonly string[],
  isExecutable: IsExecutable = isExecutableFile,
): string | undefined {
  if (!PROGRAM_NAME.test(name)) return undefined;
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, name);
    if (isExecutable(file)) return file;
  }
  return undefined;
}

/**
 * The PATH a child process gets: the fixed system directories that exist, then the exact directory
 * of each resolved binary (absolute paths only), without repeats. Never an inherited PATH.
 */
export function fixedPath(binaries: readonly string[], stat: StatDir = statDir): string {
  const dirs = [
    ...SYSTEM_BIN_DIRS,
    ...binaries.filter((binary) => isAbsolute(binary)).map((binary) => dirname(binary)),
  ];
  return [...new Set(dirs.filter((dir) => trustedDir(dir, stat)))].join(delimiter);
}

/** Where programs are looked up: the fixed system directories, then the trusted PATH entries. */
export function searchDirs(env: NodeJS.ProcessEnv, stat: StatDir = statDir): string[] {
  const system = SYSTEM_BIN_DIRS.filter((dir) => trustedDir(dir, stat));
  return [...new Set([...system, ...trustedDirs(env.PATH, stat)])];
}

/** The programs the Fixer starts, each an absolute path, and the PATH their processes get. */
export interface Toolchain {
  readonly git: string;
  readonly gh: string;
  readonly tirion: string;
  readonly node: string;
  readonly path: string;
}

export interface ToolchainOptions {
  readonly stat?: StatDir;
  readonly isExecutable?: IsExecutable;
  /** The running Node.js (its directory also holds `npm`, which the Judge's checks run). */
  readonly node?: string;
}

/**
 * Resolves `git`, `gh` and `tirion` once, at start-up: the fixed system directories first, then the
 * trusted (absolute, not world-writable) entries of `env.PATH`. Returns the absolute programs and
 * the fixed PATH for their processes, or the first program it could not find.
 */
export function resolveToolchain(
  env: NodeJS.ProcessEnv,
  options: ToolchainOptions = {},
): Toolchain | { missing: string } {
  const stat = options.stat ?? statDir;
  const dirs = searchDirs(env, stat);
  const found: Record<string, string> = {};
  for (const name of ["git", "gh", "tirion"]) {
    const binary = findBinary(name, dirs, options.isExecutable);
    if (binary === undefined) return { missing: name };
    found[name] = binary;
  }
  const node = options.node ?? process.execPath;
  const git = found.git ?? "";
  const gh = found.gh ?? "";
  const tirion = found.tirion ?? "";
  return { git, gh, tirion, node, path: fixedPath([node, git, gh, tirion], stat) };
}

/** `name`'s absolute path (system directories, then trusted PATH entries); throws when missing. */
export function requireBinary(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const binary = findBinary(name, searchDirs(env));
  if (binary === undefined) throw new Error(`${name} was not found in a trusted directory`);
  return binary;
}
