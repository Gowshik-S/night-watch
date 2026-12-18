import { isDecoyPath, type RequestLogLine, type UserAgentClass } from "@night-watch/shared";

/** Which part of a shop visit a request belongs to. */
export type PathKind = "browse" | "account" | "upload" | "order" | "decoy" | "other";

export type SubjectKind = "visitor" | "address";

/** Counts for one subject over one bucket. Limited (429) requests only add to `limited`. */
export interface WindowCounts {
  requests: number;
  limited: number;
  errors: number;
  loginAttempts: number;
  failedLogins: number;
  decoyHits: number;
  /** Phase 5: requests carrying a current or retired decoy key. */
  decoyKeyUses: number;
  browse: number;
  account: number;
  uploads: number;
  orders: number;
  other: number;
  reqBytes: number;
  resBytes: number;
  durationMs: number;
  maxDurationMs: number;
  uaBrowser: number;
  uaScript: number;
  uaUnknown: number;
  pathCounts: Record<string, number>;
}

export interface WindowRow extends WindowCounts {
  readonly windowStartMs: number;
  readonly windowMs: number;
  readonly subjectKind: SubjectKind;
  readonly subject: string;
  readonly address: string;
}

/** Paths are attacker-controlled: keep them short, and keep only the busiest few per bucket. */
export const MAX_PATH_CHARS = 100;
export const MAX_PATHS_PER_ROW = 20;
export const OTHER_PATHS = "(other paths)";

/**
 * A path as Sentinel stores it: attacker-controlled, so only printable ASCII is kept (anything else
 * becomes `?`) and it is cut to MAX_PATH_CHARS. It is only ever stored and passed on as data.
 */
export function safePath(path: string): string {
  return path.slice(0, MAX_PATH_CHARS).replace(/[^\x20-\x7e]/g, "?");
}

/**
 * What a request was for. A decoy is matched leniently (case, repeated or trailing slashes, and any
 * path inside a decoy: `/wp-admin/`, `/.git/HEAD`), see `isDecoyPath`.
 */
export function pathKind(
  line: Pick<RequestLogLine, "method" | "path"> & Partial<Pick<RequestLogLine, "decoy">>,
  decoys: ReadonlySet<string>,
): PathKind {
  if (line.decoy === true || isDecoyPath(line.path, decoys)) return "decoy";
  if (line.method === "GET" && line.path === "/shops") return "browse";
  if (line.method === "POST" && (line.path === "/auth/login" || line.path === "/auth/register"))
    return "account";
  if (line.method === "POST" && line.path === "/upload") return "upload";
  if (line.method === "POST" && line.path === "/orders") return "order";
  return "other";
}

export function emptyCounts(): WindowCounts {
  return {
    requests: 0,
    limited: 0,
    errors: 0,
    loginAttempts: 0,
    failedLogins: 0,
    decoyHits: 0,
    decoyKeyUses: 0,
    browse: 0,
    account: 0,
    uploads: 0,
    orders: 0,
    other: 0,
    reqBytes: 0,
    resBytes: 0,
    durationMs: 0,
    maxDurationMs: 0,
    uaBrowser: 0,
    uaScript: 0,
    uaUnknown: 0,
    pathCounts: {},
  };
}

const KIND_FIELD = {
  browse: "browse",
  account: "account",
  upload: "uploads",
  order: "orders",
  decoy: "decoyHits",
  other: "other",
} as const satisfies Record<PathKind, keyof WindowCounts>;

const UA_FIELD = {
  browser: "uaBrowser",
  script: "uaScript",
  unknown: "uaUnknown",
} as const satisfies Record<UserAgentClass, keyof WindowCounts>;

/** Adds one log line to the counts. */
export function addLine(
  counts: WindowCounts,
  line: RequestLogLine,
  decoys: ReadonlySet<string>,
): void {
  if (line.outcome === "limited") {
    counts.limited += 1;
    return;
  }
  counts.requests += 1;
  counts[KIND_FIELD[pathKind(line, decoys)]] += 1;
  if (line.status >= 400) counts.errors += 1;
  if (line.decoy_key_used === true) counts.decoyKeyUses += 1;
  if (line.method === "POST" && line.path === "/auth/login") {
    counts.loginAttempts += 1;
    if (line.status === 401) counts.failedLogins += 1;
  }
  counts.reqBytes += line.req_bytes;
  counts.resBytes += line.res_bytes;
  counts.durationMs += line.duration_ms;
  counts.maxDurationMs = Math.max(counts.maxDurationMs, line.duration_ms);
  counts[UA_FIELD[line.user_agent_class]] += 1;
  const path = safePath(line.path);
  counts.pathCounts[path] = (counts.pathCounts[path] ?? 0) + 1;
}

/** Keeps the busiest paths and folds the rest into one entry, so a scanner can't bloat a row. */
export function capPaths(
  pathCounts: Readonly<Record<string, number>>,
  max = MAX_PATHS_PER_ROW,
): Record<string, number> {
  const sorted = Object.entries(pathCounts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const kept = Object.fromEntries(sorted.slice(0, max));
  const rest = sorted.slice(max).reduce((total, [, n]) => total + n, 0);
  if (rest > 0) kept[OTHER_PATHS] = (kept[OTHER_PATHS] ?? 0) + rest;
  return kept;
}

export function bucketStart(ms: number, bucketMs: number): number {
  return Math.floor(ms / bucketMs) * bucketMs;
}

/**
 * Turns log lines into per-bucket rows, one per visitor and one per address. Pure: the same lines
 * always give the same rows, in a stable order.
 */
export function aggregate(
  lines: readonly RequestLogLine[],
  bucketMs: number,
  decoyPaths: readonly string[],
): WindowRow[] {
  const decoys = new Set(decoyPaths);
  const rows = new Map<string, WindowRow>();
  const rowFor = (
    start: number,
    kind: SubjectKind,
    subject: string,
    address: string,
  ): WindowRow => {
    const key = `${String(start)}|${kind}|${subject}`;
    let row = rows.get(key);
    if (row === undefined) {
      row = {
        windowStartMs: start,
        windowMs: bucketMs,
        subjectKind: kind,
        subject,
        address,
        ...emptyCounts(),
      };
      rows.set(key, row);
    }
    return row;
  };
  for (const line of lines) {
    const start = bucketStart(Date.parse(line.ts), bucketMs);
    addLine(rowFor(start, "visitor", line.visitor_id, line.address), line, decoys);
    addLine(rowFor(start, "address", line.address, line.address), line, decoys);
  }
  return [...rows.values()]
    .map((row) => ({ ...row, pathCounts: capPaths(row.pathCounts) }))
    .sort(
      (a, b) =>
        a.windowStartMs - b.windowStartMs ||
        a.subjectKind.localeCompare(b.subjectKind) ||
        a.subject.localeCompare(b.subject),
    );
}

/** Adds `row`'s counts into `total`. */
export function sumInto(total: WindowCounts, row: WindowCounts): WindowCounts {
  for (const key of Object.keys(total) as (keyof WindowCounts)[]) {
    if (key === "pathCounts") {
      for (const [path, n] of Object.entries(row.pathCounts))
        total.pathCounts[path] = (total.pathCounts[path] ?? 0) + n;
    } else if (key === "maxDurationMs") {
      total.maxDurationMs = Math.max(total.maxDurationMs, row.maxDurationMs);
    } else {
      total[key] += row[key];
    }
  }
  return total;
}
