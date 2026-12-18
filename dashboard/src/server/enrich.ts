/**
 * Turns an `events` row into the event the browser gets: parsed payload, the immutable details the
 * agents' event does not carry yet (see state/event-map.ts), and every string masked.
 */
import { maskDeep, maskText } from "../state/mask.js";
import { asPayload, num, type Payload } from "../state/payload.js";
import type { WireEvent } from "../state/types.js";

export interface EventRow {
  readonly id: number;
  readonly type: string;
  readonly incident_id: number | null;
  readonly action_id: string | null;
  readonly data: string;
  readonly created_at_ms: number;
}

/** Read-only lookups of rows that never change once written. */
export interface Lookups {
  decision(id: number): Payload | null;
  incident(id: number): Payload | null;
}

export const NO_LOOKUPS: Lookups = { decision: () => null, incident: () => null };

/** Decision columns copied into `decision_recorded`, as `payload key: column`. */
const DECISION_FIELDS: Readonly<Record<string, string>> = {
  confidence: "confidence",
  attack_type: "attack_type",
  evidence: "analysis_evidence",
  analysis_source: "analysis_source",
  proposed_action: "proposed_action",
  proposed_duration_seconds: "proposed_duration_seconds",
  proposal_source: "proposal_source",
  final_duration_seconds: "final_duration_seconds",
  reason: "reason",
  notes: "notes",
};

/** Incident columns that never change after the incident opens. */
const INCIDENT_FIELDS: Readonly<Record<string, string>> = {
  subject_kind: "subject_kind",
  subject: "subject",
  address: "address",
  first_seen_ms: "first_seen_ms",
};

export function parseData(raw: string): Payload {
  try {
    return asPayload(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** Adds `row[column]` as `payload[key]` for each field the payload does not have yet. */
export function fillMissing(
  data: Payload,
  row: Payload | null,
  fields: Readonly<Record<string, string>>,
): Payload {
  if (row === null) return data;
  const out: Record<string, unknown> = { ...data };
  for (const [key, column] of Object.entries(fields)) {
    if (out[key] === undefined && row[column] !== undefined) out[key] = row[column];
  }
  return out;
}

export function enrich(
  type: string,
  data: Payload,
  incidentId: number | null,
  lookups: Lookups,
): Payload {
  if (type === "decision_recorded") {
    const decisionId = num(data, "decision_id");
    return decisionId === null
      ? data
      : fillMissing(data, lookups.decision(decisionId), DECISION_FIELDS);
  }
  if (type === "incident_opened" && incidentId !== null) {
    return fillMissing(data, lookups.incident(incidentId), INCIDENT_FIELDS);
  }
  return data;
}

export function toWireEvent(row: EventRow, lookups: Lookups = NO_LOOKUPS): WireEvent {
  const data = enrich(row.type, parseData(row.data), row.incident_id, lookups);
  return {
    id: row.id,
    type: row.type,
    incidentId: row.incident_id,
    actionId: row.action_id === null ? null : maskText(row.action_id),
    data: asPayload(maskDeep(data)),
    createdAtMs: row.created_at_ms,
  };
}
