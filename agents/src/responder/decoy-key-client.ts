import { decoyKeyStateSchema, type DecoyKeyRequest, type DecoyKeyState } from "@night-watch/shared";
import type { FetchLike } from "./limits-client.js";

/** The demo shop's internal decoy-key endpoint, as the agents see it. */
export interface DecoyKeyClient {
  /** Serves the key from now on; resolves with the shop's state, or throws when it refused. */
  put(request: DecoyKeyRequest): Promise<DecoyKeyState>;
  get(): Promise<DecoyKeyState>;
}

/** Calls `PUT/GET /internal/decoy-key` with the bearer token (same API and token as the limits). */
export class HttpDecoyKeyClient implements DecoyKeyClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly timeoutMs = 5_000,
  ) {}

  async put(request: DecoyKeyRequest): Promise<DecoyKeyState> {
    const response = await this.call({
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    if (response.status !== 200 && response.status !== 201)
      throw new Error(`PUT /internal/decoy-key returned ${String(response.status)}`);
    return decoyKeyStateSchema.parse(await response.json());
  }

  async get(): Promise<DecoyKeyState> {
    const response = await this.call({ method: "GET" });
    if (!response.ok)
      throw new Error(`GET /internal/decoy-key returned ${String(response.status)}`);
    return decoyKeyStateSchema.parse(await response.json());
  }

  private call(init: RequestInit): Promise<Response> {
    return this.fetchImpl(new URL("/internal/decoy-key", this.baseUrl).href, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        authorization: `Bearer ${this.token}`,
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }
}
