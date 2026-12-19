/**
 * Live data for the screen: Server-Sent Events from the read-only API, folded by the pure reducer.
 * On reload the stream replays every event from the start, so the screen matches the database. The
 * browser resends the last event ID on reconnect, and the reducer ignores repeats.
 */
import { useEffect, useState } from "react";
import { initialState } from "../state/ops.js";
import { reduce } from "../state/reducer.js";
import { applyTraffic } from "../state/traffic.js";
import type { DashboardState, WireEvent } from "../state/types.js";
import {
  parseEventMessage,
  parseNightShiftResponse,
  parseSummaryResponse,
  parseTrafficRows,
  type NightShiftResponse,
  type SummaryResponse,
} from "../state/wire.js";

export type Connection = "connecting" | "live" | "reconnecting";

const FLUSH_MS = 150;
const TRAFFIC_MS = 2000;

export function useDashboard(): { state: DashboardState; connection: Connection } {
  const [state, setState] = useState<DashboardState>(initialState);
  const [connection, setConnection] = useState<Connection>("connecting");

  useEffect(() => {
    let pending: WireEvent[] = [];
    const source = new EventSource("/api/stream?after=0");
    source.onopen = () => {
      setConnection("live");
    };
    source.onerror = () => {
      setConnection("reconnecting");
    };
    source.onmessage = (message: MessageEvent<string>) => {
      const event = parseEventMessage(message.data);
      if (event !== null) pending.push(event);
    };
    // Apply events in batches, so a long replay does not re-render once per event.
    const flush = setInterval(() => {
      if (pending.length === 0) return;
      const batch = pending;
      pending = [];
      setState((current) => batch.reduce((state, event) => reduce(state, event), current));
    }, FLUSH_MS);
    return () => {
      clearInterval(flush);
      source.close();
    };
  }, []);

  useEffect(() => {
    let cursor = 0;
    let stopped = false;
    const poll = async (): Promise<void> => {
      try {
        const response = await fetch(`/api/traffic?after=${String(cursor)}`);
        if (!response.ok || stopped) return;
        const rows = parseTrafficRows(await response.json());
        if (rows.length === 0) return;
        cursor = Math.max(cursor, ...rows.map((row) => row.id));
        setState((current) => applyTraffic(current, rows));
      } catch {
        // The API is not up yet; the next poll tries again.
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), TRAFFIC_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);

  return { state, connection };
}

/** The current time, ticking once a second (for countdowns). */
export function useNow(stepMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, stepMs);
    return () => {
      clearInterval(timer);
    };
  }, [stepMs]);
  return now;
}

/**
 * A GET from the read-only API, parsed, refreshed every 10 seconds. A response that does not parse
 * is ignored and the last good one kept.
 */
function usePolled<T>(url: string, parse: (value: unknown) => T | null): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    let stopped = false;
    const load = async (): Promise<void> => {
      try {
        const response = await fetch(url);
        if (!response.ok || stopped) return;
        const body = parse(await response.json());
        if (body !== null) setValue(body);
      } catch {
        // Keep the last answer.
      }
    };
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [url, parse]);
  return value;
}

/**
 * The night summary from the API (and the Reporter's summary once it is written). `latest`: the
 * server works out the night with the agents' time zone and cutoff.
 */
export function useSummary(): SummaryResponse | null {
  return usePolled("/api/summary/latest", parseSummaryResponse);
}

/** The agents' night-shift log for the latest night. */
export function useNightShift(): NightShiftResponse | null {
  return usePolled("/api/night-shift/latest", parseNightShiftResponse);
}
