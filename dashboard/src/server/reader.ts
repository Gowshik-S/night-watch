/**
 * Read-only access to the Night Watch database. The file is opened with `readOnly: true` and
 * `query_only`, so nothing here can write, even by mistake. The agents may not have created the
 * database yet: then every read returns nothing and the next read tries to open it again.
 */
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Payload } from "../state/payload.js";
import type { TrafficRow } from "../state/traffic.js";
import type { WireEvent } from "../state/types.js";
import { toWireEvent, type EventRow, type Lookups } from "./enrich.js";

export function openReadOnly(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("SELECT id FROM events LIMIT 1").get();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

type Raw = Record<string, unknown>;

const int = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) ? value : null;
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** A row as SQLite returned it, with its types checked. */
export function toEventRow(raw: Raw): EventRow | null {
  const id = int(raw.id);
  if (id === null) return null;
  return {
    id,
    type: str(raw.type) ?? "unknown",
    incident_id: int(raw.incident_id),
    action_id: str(raw.action_id),
    data: str(raw.data) ?? "{}",
    created_at_ms: int(raw.created_at_ms) ?? 0,
  };
}

export function toTrafficRow(raw: Raw): TrafficRow | null {
  const id = int(raw.id);
  const windowStartMs = int(raw.window_start_ms);
  const windowMs = int(raw.window_ms);
  const requests = int(raw.requests);
  if (id === null || windowStartMs === null || windowMs === null || requests === null) return null;
  return { id, windowStartMs, windowMs, requests };
}

interface Statements {
  readonly events: StatementSync;
  readonly eventsBetween: StatementSync;
  readonly latest: StatementSync;
  readonly traffic: StatementSync;
  readonly decision: StatementSync;
  readonly incident: StatementSync;
}

export type Opener = (path: string) => DatabaseSync;

export class EventReader {
  private db: DatabaseSync | null = null;
  private statements: Statements | null = null;
  private lastAttemptMs = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly path: string,
    private readonly open: Opener = openReadOnly,
    private readonly retryMs = 1000,
    private readonly now: () => number = Date.now,
  ) {}

  /** True once the database is open. */
  get ready(): boolean {
    return this.connect() !== null;
  }

  private connect(): Statements | null {
    if (this.statements !== null) return this.statements;
    if (this.now() - this.lastAttemptMs < this.retryMs) return null;
    this.lastAttemptMs = this.now();
    try {
      const db = this.open(this.path);
      this.db = db;
      this.statements = {
        events: db.prepare(
          "SELECT id, type, incident_id, action_id, data, created_at_ms FROM events WHERE id > ? ORDER BY id LIMIT ?",
        ),
        eventsBetween: db.prepare(
          "SELECT id, type, incident_id, action_id, data, created_at_ms FROM events WHERE created_at_ms >= ? AND created_at_ms < ? ORDER BY id",
        ),
        latest: db.prepare("SELECT max(id) AS id FROM events"),
        traffic: db.prepare(
          "SELECT id, window_start_ms, window_ms, requests FROM traffic_windows WHERE id > ? AND subject_kind = 'address' ORDER BY id LIMIT ?",
        ),
        decision: db.prepare("SELECT * FROM decisions WHERE id = ?"),
        incident: db.prepare(
          "SELECT subject_kind, subject, address, first_seen_ms FROM incidents WHERE id = ?",
        ),
      };
      return this.statements;
    } catch {
      this.close();
      return null;
    }
  }

  /** Runs a read; on an error the connection is dropped and reopened on a later read. */
  private read<T>(fallback: T, work: (s: Statements) => T): T {
    const statements = this.connect();
    if (statements === null) return fallback;
    try {
      return work(statements);
    } catch {
      this.close();
      return fallback;
    }
  }

  private lookups(s: Statements): Lookups {
    const one = (statement: StatementSync, id: number): Payload | null => {
      try {
        return (statement.get(id) as Payload | undefined) ?? null;
      } catch {
        return null;
      }
    };
    return { decision: (id) => one(s.decision, id), incident: (id) => one(s.incident, id) };
  }

  private toWire(s: Statements, rows: unknown[]): WireEvent[] {
    const lookups = this.lookups(s);
    return rows.flatMap((raw) => {
      const row = toEventRow(raw as Raw);
      return row === null ? [] : [toWireEvent(row, lookups)];
    });
  }

  /** Events after `after`, in ID order. */
  events(after: number, limit: number): WireEvent[] {
    return this.read([], (s) => this.toWire(s, s.events.all(after, limit)));
  }

  /** Events created in `[fromMs, toMs)`, in ID order. */
  eventsBetween(fromMs: number, toMs: number): WireEvent[] {
    return this.read([], (s) => this.toWire(s, s.eventsBetween.all(fromMs, toMs)));
  }

  latestEventId(): number | null {
    return this.read(null, (s) => int((s.latest.get() as Raw | undefined)?.id));
  }

  traffic(after: number, limit: number): TrafficRow[] {
    return this.read([], (s) =>
      s.traffic.all(after, limit).flatMap((raw) => {
        const row = toTrafficRow(raw);
        return row === null ? [] : [row];
      }),
    );
  }

  close(): void {
    this.statements = null;
    const db = this.db;
    this.db = null;
    if (db?.isOpen === true) db.close();
  }
}
