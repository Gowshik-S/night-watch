import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** What `npm run graph-login` saves: a delegated sign-in's refresh token (a secret). */
export const tokenFileSchema = z.object({
  version: z.literal(1),
  tenant: z.string().min(1),
  client_id: z.string().min(1),
  refresh_token: z.string().min(1),
  scope: z.string(),
  saved_at: z.string(),
});
export type GraphTokenFile = z.infer<typeof tokenFileSchema>;

function isRepositoryRoot(dir: string): boolean {
  if (existsSync(join(dir, ".git"))) return true;
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) return false;
  try {
    const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { workspaces?: unknown };
    return Array.isArray(parsed.workspaces);
  } catch {
    return false;
  }
}

/** The repository (a `.git` folder, or the npm workspaces root) holding `from`, if any. */
export function repositoryRoot(from = dirname(fileURLToPath(import.meta.url))): string | undefined {
  let dir = resolve(from);
  for (;;) {
    if (isRepositoryRoot(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** `path` with symbolic links resolved as far as it exists. */
function realish(path: string): string {
  let existing = resolve(path);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...rest);
}

/** Why the token file can't live at `path` (inside the repository), or undefined. */
export function tokenFileProblem(path: string, repoRoot: string | undefined): string | undefined {
  if (repoRoot === undefined) return undefined;
  const inside = relative(realish(repoRoot), realish(path));
  const outside = inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  if (!outside)
    return `NW_GRAPH_TOKEN_FILE (${path}) is inside the repository; keep the sign-in token outside it, for example in ~/.night-watch/`;
  return undefined;
}

/** Reads the saved sign-in; throws a clear reason (never the token) when it is missing or broken. */
export function readTokenFile(path: string): GraphTokenFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`no Microsoft sign-in saved at ${path}: run npm run graph-login first`);
  }
  try {
    return tokenFileSchema.parse(JSON.parse(text));
  } catch {
    throw new Error(`${path} is not a Night Watch sign-in file: run npm run graph-login again`);
  }
}

/**
 * Saves the sign-in readable by its owner only (0600, folder 0700), in one step (temp file, then
 * rename), so a crash never leaves half a token. Refuses a path inside the repository.
 */
export function writeTokenFile(
  path: string,
  data: GraphTokenFile,
  repoRoot: string | undefined,
): void {
  const problem = tokenFileProblem(path, repoRoot);
  if (problem !== undefined) throw new Error(problem);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}
