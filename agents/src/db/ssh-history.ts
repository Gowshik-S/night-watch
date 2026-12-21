import { z } from "zod";
import type { SshHistory } from "../commander/ssh-policy.js";
import type { SshThresholds } from "../config/thresholds.js";
import type { Db } from "./database.js";

const count = z.object({ n: z.number() });

/**
 * What the SSH policy needs to know beyond the incident: how often this address was blocked before
 * (within `repeatLookbackMs` of agents' time), and how many addresses logged in to the decoy within
 * `lockdownWindowMs` of log time before the incident's newest evidence, this one included.
 */
export function sshHistory(
  db: Db,
  incident: { readonly id: number; readonly address: string; readonly lastSeenMs: number },
  t: SshThresholds,
  nowMs: number,
): SshHistory {
  const since = new Date(nowMs - t.repeatLookbackMs).toISOString();
  const earlier = count.parse(
    db
      .prepare(
        `SELECT count(*) AS n FROM actions WHERE kind = 'ssh_block' AND target = ?
           AND status IN ('done', 'expired', 'superseded') AND created_at >= ? AND incident_id <> ?`,
      )
      .get(incident.address, since, incident.id),
  ).n;
  const intruders = count.parse(
    db
      .prepare(
        `SELECT count(DISTINCT address) AS n FROM incidents
         WHERE subject LIKE 'ssh:%' AND last_seen_ms >= ? AND first_seen_ms <= ?
           AND EXISTS (SELECT 1 FROM json_each(incidents.triggers) WHERE value = 'ssh_intrusion')`,
      )
      .get(incident.lastSeenMs - t.lockdownWindowMs, incident.lastSeenMs),
  ).n;
  return { earlierBlocks: earlier, recentIntruders: intruders };
}
