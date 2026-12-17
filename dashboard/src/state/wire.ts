/**
 * Checks what the browser receives from the read-only API before it reaches the reducer. Anything
 * that is not the expected shape is dropped, never trusted.
 */
import { asPayload } from "./payload.js";
import type { TrafficRow } from "./traffic.js";
import type { WireEvent } from "./types.js";

const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

export function parseWireEvent(value: unknown): WireEvent | null {
  const raw = asPayload(value);
  const { id, type, incidentId, actionId, data, createdAtMs } = raw;
  if (!isInt(id) || id < 1 || typeof type !== "string" || !isInt(createdAtMs)) return null;
  if (incidentId !== null && !isInt(incidentId)) return null;
  if (actionId !== null && typeof actionId !== "string") return null;
  return { id, type, incidentId, actionId, data: asPayload(data), createdAtMs };
}

/** One SSE `data:` line; null for anything that is not a valid event. */
export function parseEventMessage(text: string): WireEvent | null {
  try {
    return parseWireEvent(JSON.parse(text));
  } catch {
    return null;
  }
}

export function parseTrafficRows(value: unknown): TrafficRow[] {
  const rows = asPayload(value).rows;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((item) => {
    const row = asPayload(item);
    const { id, windowStartMs, windowMs, requests } = row;
    return isInt(id) && isInt(windowStartMs) && isInt(windowMs) && isInt(requests)
      ? [{ id, windowStartMs, windowMs, requests }]
      : [];
  });
}
