import {
  sshActionResponseSchema,
  sshStateResponseSchema,
  type SshActionResponse,
  type SshActionState,
  type SshBlockRequest,
  type SshStateResponse,
} from "@night-watch/shared";
import { z } from "zod";
import type { FetchLike } from "./limits-client.js";

export type SshPutOutcome =
  | {
      readonly status: "applied" | "unchanged";
      readonly state: SshActionState;
      readonly kicked: number;
    }
  | { readonly status: "rejected"; readonly httpStatus: number; readonly reason: string };

/** The ssh-trap's internal control API, as the Responder sees it. */
export interface SshTrapClient {
  /** Blocks an address until `expires_at` (and ends its open sessions). */
  block(address: string, request: SshBlockRequest): Promise<SshPutOutcome>;
  /** Refuses every new connection until `expires_at`. */
  lockdown(request: SshBlockRequest): Promise<SshPutOutcome>;
  /** The blocks and lockdown in force, and the ssh-trap's boot ID. */
  state(): Promise<SshStateResponse>;
  byAction(actionId: string): Promise<SshActionResponse>;
}

const errorSchema = z
  .object({ error: z.string().optional(), reason: z.string().optional() })
  .loose();

/** Calls the ssh-trap's control API with the bearer token. Network errors are thrown. */
export class HttpSshTrapClient implements SshTrapClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly timeoutMs = 5_000,
  ) {}

  block(address: string, request: SshBlockRequest): Promise<SshPutOutcome> {
    return this.put(`/internal/ssh/blocks/${encodeURIComponent(address)}`, request);
  }

  lockdown(request: SshBlockRequest): Promise<SshPutOutcome> {
    return this.put("/internal/ssh/lockdown", request);
  }

  async state(): Promise<SshStateResponse> {
    const response = await this.call("/internal/ssh/blocks", { method: "GET" });
    if (!response.ok)
      throw new Error(`GET /internal/ssh/blocks returned ${String(response.status)}`);
    return sshStateResponseSchema.parse(await response.json());
  }

  async byAction(actionId: string): Promise<SshActionResponse> {
    const response = await this.call(`/internal/ssh/actions/${encodeURIComponent(actionId)}`, {
      method: "GET",
    });
    if (!response.ok)
      throw new Error(`GET /internal/ssh/actions returned ${String(response.status)}`);
    return sshActionResponseSchema.parse(await response.json());
  }

  private async put(path: string, request: SshBlockRequest): Promise<SshPutOutcome> {
    const response = await this.call(path, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    if (response.status === 201 || response.status === 200) {
      const body = sshActionResponseSchema.safeParse(await response.json().catch(() => ({})));
      if (!body.success)
        return { status: "rejected", httpStatus: response.status, reason: "unexpected answer" };
      return {
        status: response.status === 201 ? "applied" : "unchanged",
        state: body.data.state,
        kicked: body.data.kicked,
      };
    }
    const body = errorSchema.safeParse(await response.json().catch(() => ({})));
    const reason = body.success ? (body.data.reason ?? body.data.error ?? "unknown") : "unknown";
    return { status: "rejected", httpStatus: response.status, reason };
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
