import { limitSchema, type Limit, type LimitRequest } from "@night-watch/shared";
import { z } from "zod";

export type PutOutcome =
  | { readonly status: "applied" | "unchanged" }
  | { readonly status: "rejected"; readonly httpStatus: number; readonly reason: string };

/** The demo shop's internal limits API, as the Responder sees it. */
export interface LimitsClient {
  put(visitorId: string, request: LimitRequest): Promise<PutOutcome>;
  list(): Promise<Limit[]>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const listSchema = z.object({ limits: z.array(limitSchema) });
const errorSchema = z
  .object({ error: z.string().optional(), reason: z.string().optional() })
  .loose();

/** Calls `PUT/GET /internal/limits` with the bearer token. Network errors are thrown. */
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
    if (response.status === 201) return { status: "applied" };
    if (response.status === 200) return { status: "unchanged" };
    const body = errorSchema.safeParse(await response.json().catch(() => ({})));
    const reason = body.success ? (body.data.reason ?? body.data.error ?? "unknown") : "unknown";
    return { status: "rejected", httpStatus: response.status, reason };
  }

  async list(): Promise<Limit[]> {
    const response = await this.call("/internal/limits", { method: "GET" });
    if (!response.ok) throw new Error(`GET /internal/limits returned ${String(response.status)}`);
    return listSchema.parse(await response.json()).limits;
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
