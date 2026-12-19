/**
 * The pure reducer: `reduce(state, event) -> state`. Events are applied in ID order; an event whose
 * ID is not above the last applied one is ignored, so replaying or re-delivering events is safe and
 * the same events always give the same state. No clocks: times come from the events.
 */
import { specFor } from "./event-map.js";
import { maskDeep, maskText } from "./mask.js";
import { count, initialState } from "./ops.js";
import type { ActivityItem, DashboardState, WireEvent } from "./types.js";

export const MAX_ACTIVITY = 40;
export const MAX_OTHER = 30;

function capped(items: readonly ActivityItem[], item: ActivityItem, max: number): ActivityItem[] {
  return [...items.slice(Math.max(0, items.length - max + 1)), item];
}

/** One line for an event the dashboard cannot read: its kind and a short look at its payload. */
export function describeOther(event: WireEvent, known: boolean): string {
  const name = event.type.replaceAll("_", " ");
  const payload = JSON.stringify(maskDeep(event.data));
  const shortPayload = payload.length > 120 ? `${payload.slice(0, 117)}...` : payload;
  const prefix = known ? `${name} (unexpected details)` : name;
  return maskText(shortPayload === "{}" ? prefix : `${prefix} ${shortPayload}`);
}

export function reduce(state: DashboardState, event: WireEvent): DashboardState {
  if (event.id <= state.lastEventId) return state;
  const base: DashboardState = {
    ...count(state, "events"),
    lastEventId: event.id,
    firstEventMs: state.firstEventMs ?? event.createdAtMs,
    lastEventMs: event.createdAtMs,
  };
  const spec = specFor(event.type);
  const handled = spec?.handle(base, event) ?? null;
  const item = (text: string): ActivityItem => ({
    id: event.id,
    atMs: event.createdAtMs,
    type: event.type,
    text,
    incidentId: event.incidentId,
  });
  if (handled === null) {
    return {
      ...base,
      other: capped(base.other, item(describeOther(event, spec !== undefined)), MAX_OTHER),
    };
  }
  // The newest incident with activity is the current one (only if the screen tracks it).
  const tracked = event.incidentId !== null && event.incidentId in handled.state.incidents;
  return {
    ...handled.state,
    currentIncidentId: tracked ? event.incidentId : handled.state.currentIncidentId,
    activity: capped(handled.state.activity, item(handled.text), MAX_ACTIVITY),
  };
}

/** Folds events into a state (from scratch by default). */
export function replay(
  events: readonly WireEvent[],
  from: DashboardState = initialState(),
): DashboardState {
  return events.reduce((state, event) => reduce(state, event), from);
}
