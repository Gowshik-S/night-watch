import { setTimeout as sleep } from "node:timers/promises";

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export const silentLogger: Logger = { info: () => undefined, error: () => undefined };

/** A JSON-lines logger on stdout/stderr. */
export const jsonLogger: Logger = {
  info: (message, fields) => {
    process.stdout.write(
      `${JSON.stringify({ ts: new Date().toISOString(), level: "info", message, ...fields })}\n`,
    );
  },
  error: (message, fields) => {
    process.stderr.write(
      `${JSON.stringify({ ts: new Date().toISOString(), level: "error", message, ...fields })}\n`,
    );
  },
};

/** Waits `ms`, or less when `signal` aborts. Leaves no listener behind on the signal. */
export async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, signal === undefined ? {} : { signal });
  } catch (error) {
    if (signal?.aborted !== true) throw error;
  }
}

/** The error's message, or the value as text. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
