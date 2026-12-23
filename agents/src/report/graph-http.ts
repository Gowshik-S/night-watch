import { DeliveryInterrupted } from "./channel.js";
import { pause, retryAfterMs, type FetchLike } from "./discord.js";

export interface HttpOptions {
  readonly fetch?: FetchLike;
  /** Each request's time limit. */
  readonly timeoutMs?: number;
  /** Wait before the one retry when the answer names no Retry-After. */
  readonly retryDelayMs?: number;
  /** The longest Retry-After worth waiting for; a longer one fails the call for now. */
  readonly maxRetryAfterMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 15_000;

export interface HttpAnswer {
  readonly status: number;
  readonly ok: boolean;
  /** The JSON body, or undefined when there is none (or it isn't JSON). Never put in an error. */
  readonly json: unknown;
}

export interface PostRequest {
  /** What is being called, for errors ("Microsoft sign-in"). Never the URL's secrets. */
  readonly label: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** True for the request that delivers: stopped mid-request it may have arrived. */
  readonly delivers: boolean;
  /** Network errors are retried once too (safe only for requests that change nothing). */
  readonly retryNetworkErrors: boolean;
}

/** Bodies longer than this are not parsed (Microsoft's answers are a few hundred bytes). */
const MAX_BODY_CHARS = 100_000;

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === "" || text.length > MAX_BODY_CHARS) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function networkProblem(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && error.name === "TimeoutError")
    return `timed out after ${String(Math.ceil(timeoutMs / 1000))} s`;
  return error instanceof Error ? error.name : "network error";
}

const retryable = (status: number): boolean => status === 429 || status >= 500;

/**
 * POSTs with a time limit, no redirects and one retry on 429 or 5xx that honours Retry-After.
 * Answers with the last response (whatever its status); throws on a network error with only the
 * error's kind (never the URL, headers or body), or `DeliveryInterrupted` on shutdown.
 */
export async function postWithRetry(
  request: PostRequest,
  options: HttpOptions,
  signal: AbortSignal | undefined,
): Promise<HttpAnswer> {
  const doFetch = options.fetch ?? ((u, init) => fetch(u, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetryAfter = options.maxRetryAfterMs ?? 30_000;
  const stopped = (): boolean => signal?.aborted === true;
  let wait = 0;
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0 && !(await pause(wait, signal))) throw new DeliveryInterrupted(false);
    if (stopped()) throw new DeliveryInterrupted(false);
    const timeout = AbortSignal.timeout(timeoutMs);
    let answer: HttpAnswer;
    let response: Response;
    try {
      response = await doFetch(request.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        redirect: "error",
        signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
      });
      answer = { status: response.status, ok: response.ok, json: await readJson(response) };
    } catch (error) {
      if (stopped()) throw new DeliveryInterrupted(request.delivers);
      if (attempt === 0 && request.retryNetworkErrors) {
        wait = options.retryDelayMs ?? 1000;
        continue;
      }
      throw new Error(`${request.label} failed: ${networkProblem(error, timeoutMs)}`, {
        cause: error,
      });
    }
    if (attempt > 0 || !retryable(answer.status)) return answer;
    const asked = retryAfterMs(response);
    if (asked !== undefined && asked > maxRetryAfter) return answer;
    wait = asked ?? options.retryDelayMs ?? 1000;
  }
}

/** `application/x-www-form-urlencoded` request headers and body. */
export function formRequest(fields: Readonly<Record<string, string>>) {
  return {
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields).toString(),
  };
}
