import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { GitFixture } from "./fixer-support.js";

/**
 * `candidate` as an absolute, normalised path inside `root` (resolved from `root` when relative),
 * or an error. Refuses an empty path, a NUL byte,
 * any `..` part, an absolute path outside the root, and a path whose existing part leads out of
 * the root through a symlink (the deepest existing ancestor is resolved with `realpath`).
 */
export function containedPath(root: string, candidate: string): string {
  if (candidate === "" || candidate.includes("\0")) throw new Error("the path is empty or invalid");
  if (candidate.split(/[\\/]/).includes(".."))
    throw new Error(`the path ${candidate} must not contain ".."`);
  const realRoot = realpathSync(root);
  const target = resolve(root, candidate);
  let existing = target;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(basename(existing));
    existing = parent;
  }
  const real = join(realpathSync(existing), ...rest);
  const inside = relative(realRoot, real);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    throw new Error(`the path ${candidate} is outside ${realRoot}`);
  return target;
}

/** What `fixer-child.ts` is told to do, every path already checked against the root. */
export interface ChildSpec {
  readonly dbPath: string;
  readonly journalPath: string;
  readonly fixture: GitFixture;
  readonly slowMs: number;
}

const rawSpec = z.object({
  dbPath: z.string(),
  journalPath: z.string(),
  fixture: z.object({
    repo: z.string(),
    remote: z.string(),
    fixesDir: z.string(),
    fakeTirion: z.string(),
    tirionLog: z.string(),
  }),
  slowMs: z.number().int().min(0).max(600_000),
});

/** Parses the child's spec (JSON text), keeping every path inside `root`. Throws otherwise. */
export function parseChildSpec(root: string, text: string): ChildSpec {
  const raw = rawSpec.parse(JSON.parse(text));
  const inside = (path: string) => containedPath(root, path);
  return {
    dbPath: inside(raw.dbPath),
    journalPath: inside(raw.journalPath),
    fixture: {
      repo: inside(raw.fixture.repo),
      remote: inside(raw.fixture.remote),
      fixesDir: inside(raw.fixture.fixesDir),
      fakeTirion: inside(raw.fixture.fakeTirion),
      tirionLog: inside(raw.fixture.tirionLog),
    },
    slowMs: raw.slowMs,
  };
}
