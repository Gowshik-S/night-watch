import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanTempDirs, tempDir } from "../testing/support.js";
import {
  findBinary,
  fixedPath,
  isExecutableFile,
  requireBinary,
  resolveToolchain,
  searchDirs,
  statDir,
  SYSTEM_BIN_DIRS,
  trustedDir,
  trustedDirs,
  type StatDir,
} from "./binaries.js";

afterEach(cleanTempDirs);

/** A file system of directories only: path to mode. */
function fakeStat(dirs: Record<string, number>): StatDir {
  return (dir) => {
    const mode = dirs[dir];
    return mode === undefined ? undefined : { isDirectory: true, mode };
  };
}

const SYSTEM = Object.fromEntries(SYSTEM_BIN_DIRS.map((dir) => [dir, 0o755]));

describe("trusted directories", () => {
  it("accepts only absolute, normalised, existing directories nobody else can write to", () => {
    const stat = fakeStat({ "/usr/bin": 0o755, "/opt/tools": 0o775, "/tmp/open": 0o777 });
    expect(trustedDir("/usr/bin", stat)).toBe(true);
    expect(trustedDir("/opt/tools", stat)).toBe(true);
    expect(trustedDir("/tmp/open", stat)).toBe(false);
    expect(trustedDir("/missing", stat)).toBe(false);
    expect(trustedDir("", stat)).toBe(false);
    expect(trustedDir("bin", stat)).toBe(false);
    expect(trustedDir(".", stat)).toBe(false);
    expect(trustedDir("/usr/../usr/bin", stat)).toBe(false);
    expect(trustedDir("/usr/bin/", stat)).toBe(false);
  });

  it("is false for a file", () => {
    const file = join(tempDir(), "file");
    writeFileSync(file, "");
    expect(trustedDir(file)).toBe(false);
    expect(statDir(file)).toMatchObject({ isDirectory: false });
    expect(statDir(join(file, "nope"))).toBeUndefined();
  });

  it("keeps a PATH's trusted entries in order, once each", () => {
    const stat = fakeStat({ "/a": 0o755, "/b": 0o755, "/w": 0o777 });
    const path = ["/b", "", ".", "rel", "/w", "/a", "/b"].join(delimiter);
    expect(trustedDirs(path, stat)).toEqual(["/b", "/a"]);
    expect(trustedDirs(undefined, stat)).toEqual([]);
  });

  it("looks in the system directories before the PATH's", () => {
    const stat = fakeStat({ ...SYSTEM, "/usr/bin": 0o777, "/home/me/bin": 0o755 });
    const dirs = searchDirs({ PATH: ["/home/me/bin", "/usr/local/bin"].join(delimiter) }, stat);
    expect(dirs[0]).toBe("/usr/local/bin");
    expect(dirs).not.toContain("/usr/bin");
    expect(dirs.at(-1)).toBe("/home/me/bin");
    expect(dirs.filter((d) => d === "/usr/local/bin")).toHaveLength(1);
  });
});

describe("finding programs", () => {
  it("returns the first executable match, and never a path or odd name", () => {
    const present = new Set(["/b/git", "/c/git"]);
    const isExec = (file: string) => present.has(file);
    expect(findBinary("git", ["/a", "/b", "/c"], isExec)).toBe("/b/git");
    expect(findBinary("git", ["rel", "/c"], isExec)).toBe("/c/git");
    expect(findBinary("gh", ["/a", "/b"], isExec)).toBeUndefined();
    for (const name of ["../git", "/b/git", "git;rm", "", ".git", "a b"])
      expect(findBinary(name, ["/b"], () => true)).toBeUndefined();
  });

  it("needs an executable regular file", () => {
    const dir = tempDir();
    const plain = join(dir, "plain");
    const runnable = join(dir, "runnable");
    writeFileSync(plain, "", { mode: 0o644 });
    writeFileSync(runnable, "#!/bin/sh\n", { mode: 0o755 });
    mkdirSync(join(dir, "folder"));
    chmodSync(join(dir, "folder"), 0o755);
    expect(isExecutableFile(runnable)).toBe(true);
    expect(isExecutableFile(plain)).toBe(false);
    expect(isExecutableFile(join(dir, "folder"))).toBe(false);
    expect(isExecutableFile(join(dir, "missing"))).toBe(false);
  });

  it("builds PATH from the system directories plus each program's own directory", () => {
    const stat = fakeStat({ ...SYSTEM, "/opt/node/bin": 0o755, "/tmp/w": 0o777 });
    const path = fixedPath(["/opt/node/bin/node", "/usr/bin/git", "/tmp/w/gh", "rel/tirion"], stat);
    expect(path.split(delimiter)).toEqual([...SYSTEM_BIN_DIRS, "/opt/node/bin"]);
  });

  it("resolves the Fixer's programs once, or names the missing one", () => {
    const stat = fakeStat({ ...SYSTEM, "/home/me/bin": 0o755, "/tmp/evil": 0o777 });
    const present = new Set(["/usr/bin/git", "/home/me/bin/gh", "/home/me/bin/tirion"]);
    const options = { stat, isExecutable: (f: string) => present.has(f), node: "/opt/n/node" };
    const env = { PATH: ["/tmp/evil", "/home/me/bin", "/usr/bin"].join(delimiter) };
    const tools = resolveToolchain(env, options);
    expect(tools).toEqual({
      git: "/usr/bin/git",
      gh: "/home/me/bin/gh",
      tirion: "/home/me/bin/tirion",
      node: "/opt/n/node",
      path: [...SYSTEM_BIN_DIRS, "/home/me/bin"].join(delimiter),
    });
    present.delete("/home/me/bin/tirion");
    present.add("/tmp/evil/tirion");
    expect(resolveToolchain(env, options)).toEqual({ missing: "tirion" });
    expect(resolveToolchain({}, options)).toEqual({ missing: "gh" });
  });

  it("finds a real program, and refuses one in a world-writable folder", () => {
    expect(requireBinary("git")).toMatch(/\/git$/);
    const open = tempDir();
    chmodSync(open, 0o777);
    writeFileSync(join(open, "nw-planted"), "#!/bin/sh\n", { mode: 0o755 });
    expect(() => requireBinary("nw-planted", { PATH: open })).toThrow(/not found/);
    // A link from a trusted folder to the planted program does not make it trusted.
    const bin = tempDir();
    chmodSync(bin, 0o755);
    symlinkSync(join(open, "nw-planted"), join(bin, "nw-planted"));
    expect(() => requireBinary("nw-planted", { PATH: bin })).toThrow(/not found/);
    writeFileSync(join(bin, "nw-real"), "#!/bin/sh\n", { mode: 0o755 });
    expect(dirname(requireBinary("nw-real", { PATH: bin }))).toBe(bin);
  });
});
