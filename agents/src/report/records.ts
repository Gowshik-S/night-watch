import { z } from "zod";
import { listActions, type ActionRecord } from "../db/actions.js";
import type { Db } from "../db/database.js";
import { listDecisions, type Decision } from "../db/decisions.js";
import { getIncident, type Incident } from "../db/incidents.js";
import type { NightWindow } from "./night.js";

/** An event as stored; the type is any string, so events added by later phases still read. */
export interface RawEvent {
  readonly id: number;
  readonly type: string;
  readonly incidentId: number | null;
  readonly actionId: string | null;
  readonly data: Record<string, unknown>;
  readonly createdAtMs: number;
}

/** Served (not limited) traffic per visitor, for the cost estimate. */
export interface VisitorTraffic {
  readonly subject: string;
  readonly requests: number;
  readonly limited: number;
  readonly durationMs: number;
  readonly resBytes: number;
  readonly reqBytes: number;
  readonly pathCounts: Record<string, number>;
  /** Per window, so single-path windows can give exact per-path averages. */
  readonly windows: readonly WindowSample[];
}

export interface WindowSample {
  readonly requests: number;
  readonly durationMs: number;
  readonly bytes: number;
  readonly pathCounts: Record<string, number>;
}

/** Everything the morning report is built from, read from SQLite only. */
export interface NightRecords {
  readonly window: NightWindow;
  readonly incidents: readonly Incident[];
  readonly decisions: readonly Decision[];
  readonly actions: readonly ActionRecord[];
  readonly events: readonly RawEvent[];
  readonly traffic: readonly VisitorTraffic[];
  /** Rows of tables other phases add (`fixes`, `decoy_keys`, trap tables), when they exist. */
  readonly optional: Readonly<Record<string, readonly Record<string, unknown>[]>>;
}

export const OPTIONAL_TABLES = ["fixes", "decoy_keys", "trap_log", "trap_visits"] as const;

const eventRow = z.object({
  id: z.number(),
  type: z.string(),
  incident_id: z.number().nullable(),
  action_id: z.string().nullable(),
  data: z.string(),
  created_at_ms: z.number(),
});

function parseData(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readEvents(db: Db, window: NightWindow): RawEvent[] {
  return db
    .prepare(
      `SELECT id, type, incident_id, action_id, data, created_at_ms FROM events
       WHERE created_at_ms >= ? AND created_at_ms < ? ORDER BY id`,
    )
    .all(window.startMs, window.endMs)
    .map((raw) => {
      const row = eventRow.parse(raw);
      return {
        id: row.id,
        type: row.type,
        incidentId: row.incident_id,
        actionId: row.action_id,
        data: parseData(row.data),
        createdAtMs: row.created_at_ms,
      };
    });
}

export function tableExists(db: Db, table: string): boolean {
  return (
    db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  );
}

/** All rows of a table another phase owns, in sequence order, or [] when it doesn't exist. */
export function optionalRows(
  db: Db,
  table: (typeof OPTIONAL_TABLES)[number],
): Record<string, unknown>[] {
  if (!tableExists(db, table)) return [];
  return db
    .prepare(`SELECT * FROM ${table} ORDER BY rowid`)
    .all()
    .map((row) => ({ ...row }));
}

const trafficRow = z.object({
  subject: z.string(),
  requests: z.number(),
  limited: z.number(),
  duration_ms: z.number(),
  req_bytes: z.number(),
  res_bytes: z.number(),
  path_counts: z.string(),
});
const pathCountsSchema = z.record(z.string(), z.number());

function readTraffic(db: Db, window: NightWindow): VisitorTraffic[] {
  const bySubject = new Map<string, VisitorTraffic & { windows: WindowSample[] }>();
  const rows = db
    .prepare(
      `SELECT subject, requests, limited, duration_ms, req_bytes, res_bytes, path_counts
       FROM traffic_windows WHERE subject_kind = 'visitor' AND window_start_ms >= ? AND window_start_ms < ?
       ORDER BY id`,
    )
    .all(window.startMs, window.endMs);
  for (const raw of rows) {
    const row = trafficRow.parse(raw);
    const paths = pathCountsSchema.catch({}).parse(parseData(row.path_counts));
    const current = bySubject.get(row.subject) ?? {
      subject: row.subject,
      requests: 0,
      limited: 0,
      durationMs: 0,
      resBytes: 0,
      reqBytes: 0,
      pathCounts: {},
      windows: [],
    };
    const merged = { ...current.pathCounts };
    for (const [path, n] of Object.entries(paths)) merged[path] = (merged[path] ?? 0) + n;
    current.windows.push({
      requests: row.requests,
      durationMs: row.duration_ms,
      bytes: row.req_bytes + row.res_bytes,
      pathCounts: paths,
    });
    bySubject.set(row.subject, {
      ...current,
      requests: current.requests + row.requests,
      limited: current.limited + row.limited,
      durationMs: current.durationMs + row.duration_ms,
      resBytes: current.resBytes + row.res_bytes,
      reqBytes: current.reqBytes + row.req_bytes,
      pathCounts: merged,
    });
  }
  return [...bySubject.values()];
}

/**
 * Reads one night's records: the incidents seen or touched during the night, their decisions and
 * actions, the night's events, visitor traffic counts and any tables later phases added.
 */
export function readNightRecords(db: Db, window: NightWindow): NightRecords {
  const events = readEvents(db, window);
  const ids = new Set<number>();
  for (const row of db
    .prepare("SELECT id FROM incidents WHERE first_seen_ms >= ? AND first_seen_ms < ? ORDER BY id")
    .all(window.startMs, window.endMs))
    ids.add(z.object({ id: z.number() }).parse(row).id);
  for (const event of events) if (event.incidentId !== null) ids.add(event.incidentId);
  const incidents = [...ids]
    .sort((a, b) => a - b)
    .map((id) => getIncident(db, id))
    .filter((incident): incident is Incident => incident !== undefined);
  const decisions = incidents.flatMap((incident) => listDecisions(db, incident.id));
  const actions = incidents.flatMap((incident) => listActions(db, { incidentId: incident.id }));
  const optional = Object.fromEntries(OPTIONAL_TABLES.map((t) => [t, optionalRows(db, t)]));
  return {
    window,
    incidents,
    decisions,
    actions,
    events,
    traffic: readTraffic(db, window),
    optional,
  };
}
