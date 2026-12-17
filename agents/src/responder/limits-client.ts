import {
  actionStateResponseSchema,
  limitListResponseSchema,
  type ActionState,
  type ActionStateResponse,
  type LimitListResponse,
  type LimitRequest,
} from "@night-watch/shared";
import { z } from "zod";

export type PutOutcome =
  | { readonly status: "applied" | "unchanged"; readonly state: ActionState }
  | { readonly status: "rejected"; readonly httpStatus: number; readonly reason: string };

/** The demo shop's internal limits API, as the Responder sees it. */
export interface LimitsClient {
  put(visitorId: string, request: LimitRequest): Promise<PutOutcome>;
  /** The limits in force and the shop's boot ID (it changes when the shop restarts). */
  list(): Promise<LimitListResponse>;
  /** What the shop knows about one action ID. */
  byAction(actionId: string): Promise<ActionStateResponse>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const errorSchema = z
  .object({ error: z.string().optional(), reason: z.string().optional() })
  .loose();

/** Calls the internal limits API with the bearer token. Network errors are thrown. */
export class HttpLimitsClient implements LimitsClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly timeoutMs = 5_000,
  ) {}

  async put(visitorId: string, request: LimitRequest): Promise<PutOutcome> {
    const response = await this.call(`/internal/limits/${encodeURIComponent(visitorId)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    if (response.status === 201 || response.status === 200) {
      const body = actionStateResponseSchema.safeParse(await response.json().catch(() => ({})));
      if (!body.success)
        return { status: "rejected", httpStatus: response.status, reason: "unexpected answer" };
      return { status: response.status === 201 ? "applied" : "unchanged", state: body.data.state };
    }
    const body = errorSchema.safeParse(await response.json().catch(() => ({})));
    const reason = body.success ? (body.data.reason ?? body.data.error ?? "unknown") : "unknown";
    return { status: "rejected", httpStatus: response.status, reason };
  }

  async list(): Promise<LimitListResponse> {
    const response = await this.call("/internal/limits", { method: "GET" });
    if (!response.ok) throw new Error(`GET /internal/limits returned ${String(response.status)}`);
    return limitListResponseSchema.parse(await response.json());
  }

  async byAction(actionId: string): Promise<ActionStateResponse> {
    const path = `/internal/limits/by-action/${encodeURIComponent(actionId)}`;
    const response = await this.call(path, { method: "GET" });
    if (!response.ok)
      throw new Error(`GET /internal/limits/by-action returned ${String(response.status)}`);
    return actionStateResponseSchema.parse(await response.json());
  }

  private call(path: string, init: RequestInit): Promise<Response> {
    return this.fetchImpl(new URL(path, this.baseUrl).href, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        authorization: `Bearer ${this.token}`,
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }
}
