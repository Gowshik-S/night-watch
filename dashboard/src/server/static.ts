/** Serves the built screen (Vite's output) from one folder, never outside it. */
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { FastifyInstance } from "fastify";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

export interface StaticFile {
  readonly file: string;
  readonly type: string;
  readonly immutable: boolean;
}

/**
 * The file for a URL path, or null when it would leave `root` or has a type we do not serve. Paths
 * without an extension are screen routes and get `index.html`.
 */
export function resolveStatic(root: string, urlPath: string): StaticFile | null {
  let path: string;
  try {
    path = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  } catch {
    return null;
  }
  if (path.includes("\0")) return null;
  const base = resolve(root);
  const ext = extname(path);
  const file = ext === "" ? resolve(base, "index.html") : resolve(base, `.${path}`);
  if (!file.startsWith(base + sep)) return null;
  const type = CONTENT_TYPES[extname(file)];
  if (type === undefined) return null;
  return { file, type, immutable: path.startsWith("/assets/") };
}

export function registerStatic(app: FastifyInstance, root: string): void {
  app.get("/*", async (request, reply) => {
    const found = request.url.startsWith("/api/") ? null : resolveStatic(root, request.url);
    if (found === null) return reply.code(404).send({ error: "not_found" });
    try {
      const body = await readFile(found.file);
      return await reply
        .type(found.type)
        .header(
          "cache-control",
          found.immutable ? "public, max-age=31536000, immutable" : "no-cache",
        )
        .send(body);
    } catch {
      return reply.code(404).send({ error: "not_found" });
    }
  });
}
