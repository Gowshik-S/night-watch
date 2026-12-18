import type { RequestLogLine } from "@night-watch/shared";
import { pathKind, safePath } from "./aggregate.js";

/** One visitor's decoy activity in one batch of log lines: the `decoy_hit` event's payload. */
export interface DecoyHit {
  readonly visitor: string;
  /** The first decoy page the visitor asked for in the batch, or the path that carried the key. */
  readonly path: string;
  /** The short ID of the decoy key the visitor sent (never the key itself), if any. */
  readonly key_id?: string;
  readonly hits: number;
  readonly key_uses: number;
}

type DecoyLine = Pick<
  RequestLogLine,
  "visitor_id" | "method" | "path" | "decoy" | "decoy_key_used" | "decoy_key_id"
>;

/**
 * Groups decoy page hits and decoy key uses by visitor, in the order visitors first touched a
 * decoy, so Sentinel appends one `decoy_hit` event per visitor per batch (not one per line). Pure.
 */
export function decoyHits(lines: readonly DecoyLine[], decoys: ReadonlySet<string>): DecoyHit[] {
  const byVisitor = new Map<
    string,
    { path: string; keyId?: string | undefined; hits: number; uses: number }
  >();
  for (const line of lines) {
    const hit = pathKind(line, decoys) === "decoy";
    const used = line.decoy_key_used === true;
    if (!hit && !used) continue;
    const entry = byVisitor.get(line.visitor_id) ?? { path: safePath(line.path), hits: 0, uses: 0 };
    if (hit) entry.hits += 1;
    if (used) {
      entry.uses += 1;
      entry.keyId ??= line.decoy_key_id;
    }
    byVisitor.set(line.visitor_id, entry);
  }
  return [...byVisitor.entries()].map(([visitor, e]) => ({
    visitor,
    path: e.path,
    ...(e.keyId === undefined ? {} : { key_id: e.keyId }),
    hits: e.hits,
    key_uses: e.uses,
  }));
}
