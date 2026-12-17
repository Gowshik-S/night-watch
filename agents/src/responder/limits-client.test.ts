import { describe, expect, it } from "vitest";
import { HttpLimitsClient, type FetchLike } from "./limits-client.js";

function fakeFetch(
  status: number,
  body: unknown,
  seen: { url: string; init: RequestInit }[] = [],
): FetchLike {
  return (url, init) => {
    seen.push({ url, init });
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  };
}

const request = {
  action_id: "nw-1",
  kind: "slow_down" as const,
  expires_at: "2026-12-18T03:00:00.000Z",
};

describe("HttpLimitsClient", () => {
  it("PUTs a limit with the bearer token", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const client = new HttpLimitsClient(
      "http://shop:3100",
      "secret-token-123456",
      fakeFetch(201, {}, seen),
    );
    expect(await client.put("v 1", request)).toEqual({ status: "applied" });
    expect(seen[0]?.url).toBe("http://shop:3100/internal/limits/v%201");
    expect(seen[0]?.init.method).toBe("PUT");
    expect(seen[0]?.init.headers).toMatchObject({
      authorization: "Bearer secret-token-123456",
      "content-type": "application/json",
    });
    expect(JSON.parse(seen[0]?.init.body as string)).toEqual(request);
  });

  it("tells an applied, unchanged and rejected limit apart", async () => {
    expect(
      await new HttpLimitsClient("http://s", "t", fakeFetch(200, {})).put("v", request),
    ).toEqual({ status: "unchanged" });
    expect(
      await new HttpLimitsClient(
        "http://s",
        "t",
        fakeFetch(409, { error: "action_id_conflict", reason: "used" }),
      ).put("v", request),
    ).toEqual({
      status: "rejected",
      httpStatus: 409,
      reason: "used",
    });
    expect(
      await new HttpLimitsClient("http://s", "t", fakeFetch(401, { error: "unauthorized" })).put(
        "v",
        request,
      ),
    ).toMatchObject({ reason: "unauthorized" });
    const notJson: FetchLike = () => Promise.resolve(new Response("oops", { status: 500 }));
    expect(await new HttpLimitsClient("http://s", "t", notJson).put("v", request)).toMatchObject({
      httpStatus: 500,
      reason: "unknown",
    });
  });

  it("lists the shop's limits and rejects a failed list", async () => {
    const limit = {
      visitor_id: "v",
      action_id: "nw-1",
      kind: "trap",
      created_at: "2026-12-18T02:00:00.000Z",
      expires_at: "2026-12-18T03:00:00.000Z",
    };
    expect(
      await new HttpLimitsClient("http://s", "t", fakeFetch(200, { limits: [limit] })).list(),
    ).toEqual([limit]);
    await expect(new HttpLimitsClient("http://s", "t", fakeFetch(401, {})).list()).rejects.toThrow(
      "returned 401",
    );
  });
});
