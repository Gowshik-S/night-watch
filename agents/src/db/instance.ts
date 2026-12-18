import { randomBytes } from "node:crypto";
import { z } from "zod";
import { inTransaction, type Db } from "./database.js";

const row = z.object({ instance_id: z.string() });

/** This database's id (8 hex characters), created the first time it is asked for. */
export function instanceId(db: Db, nowMs = Date.now()): string {
  return inTransaction(db, () => {
    db.prepare(
      "INSERT INTO instance (id, instance_id, created_at) VALUES (1, ?, ?) ON CONFLICT (id) DO NOTHING",
    ).run(randomBytes(4).toString("hex"), new Date(nowMs).toISOString());
    return row.parse(db.prepare("SELECT instance_id FROM instance WHERE id = 1").get()).instance_id;
  });
}
