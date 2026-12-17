import { z } from "zod";
import { inTransaction, type Db } from "../db/database.js";
import { appendEvent } from "../db/events.js";

export interface ModelCaps {
  /** Most model calls for one incident, over its whole life. */
  readonly perIncident: number;
  /** Most model calls in any rolling hour, across all incidents. */
  readonly perHour: number;
}

export type Reservation = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const HOUR_MS = 60 * 60 * 1000;
const sumRow = z.object({ n: z.number() });

/**
 * A hard cap on model calls, kept as `model_call` events in SQLite so it survives restarts. A call
 * reserves its units (one per model request it may make, repairs included) before it runs; check
 * and reserve share one transaction.
 */
export class ModelBudget {
  constructor(
    private readonly db: Db,
    private readonly caps: ModelCaps,
    private readonly now: () => number = Date.now,
  ) {}

  usedForIncident(incidentId: number): number {
    return sumRow.parse(
      this.db
        .prepare(
          "SELECT coalesce(sum(json_extract(data, '$.units')), 0) AS n FROM events WHERE type = 'model_call' AND incident_id = ?",
        )
        .get(incidentId),
    ).n;
  }

  usedInLastHour(): number {
    return sumRow.parse(
      this.db
        .prepare(
          "SELECT coalesce(sum(json_extract(data, '$.units')), 0) AS n FROM events WHERE type = 'model_call' AND created_at_ms > ?",
        )
        .get(this.now() - HOUR_MS),
    ).n;
  }

  tryReserve(incidentId: number, agentId: string, units: number): Reservation {
    return inTransaction(this.db, () => {
      if (this.usedForIncident(incidentId) + units > this.caps.perIncident)
        return {
          ok: false,
          reason: `per-incident model call cap of ${String(this.caps.perIncident)} reached`,
        };
      if (this.usedInLastHour() + units > this.caps.perHour)
        return {
          ok: false,
          reason: `per-hour model call cap of ${String(this.caps.perHour)} reached`,
        };
      appendEvent(
        this.db,
        { type: "model_call", incidentId, data: { agent: agentId, units } },
        this.now(),
      );
      return { ok: true };
    });
  }
}
