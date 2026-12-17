/**
 * Server-Sent Events: replay from the client's cursor, then stream new rows by polling the events
 * table by ID. Backpressure-safe: when the socket's buffer is full, nothing more is read until it
 * drains. Heartbeat comments keep proxies and the browser from timing the connection out.
 */
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { WireEvent } from "../state/types.js";

export interface StreamSource {
  events(after: number, limit: number): WireEvent[];
}

export interface StreamOptions {
  readonly pollMs: number;
  readonly heartbeatMs: number;
  readonly batch: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** Where to start: the browser's `Last-Event-ID` (set on reconnect) wins over `?after=`. */
export function startCursor(
  lastEventId: string | string[] | undefined,
  after: number | undefined,
): number {
  const header = Array.isArray(lastEventId) ? lastEventId[0] : lastEventId;
  if (header !== undefined && /^\d{1,15}$/.test(header.trim())) return Number(header.trim());
  return after ?? 0;
}

/** One SSE message. JSON never contains a raw newline, so one `data:` line is enough. */
export function frame(event: WireEvent): string {
  return `id: ${String(event.id)}\ndata: ${JSON.stringify(event)}\n\n`;
}

async function quietly(work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch {
    // Aborted: the client went away or the server is closing.
  }
}

export async function streamEvents(
  res: ServerResponse,
  from: number,
  source: StreamSource,
  options: StreamOptions,
  signal: AbortSignal,
): Promise<void> {
  res.writeHead(200, {
    ...options.headers,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write("retry: 3000\n\n");
  const heartbeat = setInterval(() => {
    if (!res.writableNeedDrain) res.write(": heartbeat\n\n");
  }, options.heartbeatMs);
  // A function, so the abort is read fresh after each await.
  const stopped = (): boolean => signal.aborted;
  let cursor = from;
  try {
    while (!stopped()) {
      const events = source.events(cursor, options.batch);
      for (const event of events) {
        cursor = event.id;
        if (!res.write(frame(event))) await quietly(once(res, "drain", { signal }));
        if (stopped()) break;
      }
      if (events.length < options.batch)
        await quietly(sleep(options.pollMs, undefined, { signal }));
    }
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
}
