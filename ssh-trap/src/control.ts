import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import {
  identifierSchema,
  normaliseAddress,
  sshBlockRequestSchema,
  sshLockdownRequestSchema,
  tokenMatches,
  type AddressRanges,
  type SshActionResponse,
  type SshStateResponse,
} from "@night-watch/shared";
import { z } from "zod";
import type { ApplyResult, RestrictionStore } from "./restrictions.js";
import { LOCKDOWN_ADDRESS } from "./restrictions.js";

export interface ControlDeps {
  readonly restrictions: RestrictionStore;
  /** Ends every session from an address; returns how many. */
  readonly kick: (address: string) => number;
  readonly allowlist: AddressRanges;
  /** Undefined when no usable token is set: then only `/health` answers. */
  readonly token: string | undefined;
  readonly bootId: string;
  readonly health: () => Record<string, unknown>;
}

const actionParams = z.strictObject({ actionId: identifierSchema });
const addressParams = z.strictObject({ address: z.string().min(1).max(64) });

class ControlError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    readonly reason?: string,
  ) {
    super(code);
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ControlError(400, "invalid_request");
  return result.data;
}

/** The address from the path, as the decoy records it; anything that isn't an IP is a 400. */
function addressFrom(params: unknown): string {
  const address = normaliseAddress(parse(addressParams, params).address);
  if (address === undefined) throw new ControlError(400, "invalid_request", "not an IP address");
  return address;
}

/**
 * The ssh-trap's internal control API, in the same style as the demo shop's limits API: its own
 * port, never published (in Docker, only on the `control` network), every request but `GET /health`
 * needs `Authorization: Bearer <NW_INTERNAL_TOKEN>`, and every answer carries the `boot_id`. Blocks
 * and the lockdown are idempotent by action_id; allowlisted addresses can't be blocked or kicked.
 */
export function buildControlApp(deps: ControlDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 4096, trustProxy: false });
  const { bootId, restrictions } = deps;

  app.addHook("onRequest", (request, _reply, done) => {
    if (request.method === "GET" && request.url === "/health") {
      done();
      return;
    }
    const ok = deps.token !== undefined && tokenMatches(request.headers.authorization, deps.token);
    done(ok ? undefined : new ControlError(401, "unauthorized"));
  });

  app.get("/health", () => ({
    service: "ssh-trap",
    status: "ok",
    boot_id: bootId,
    ...deps.health(),
  }));

  app.get("/internal/ssh/blocks", (): SshStateResponse => ({
    boot_id: bootId,
    blocks: restrictions.blocks(),
    lockdown: restrictions.lockdown() ?? null,
  }));

  app.get("/internal/ssh/actions/:actionId", (request): SshActionResponse => {
    const { actionId } = parse(actionParams, request.params);
    const { state, restriction } = restrictions.byAction(actionId);
    return {
      boot_id: bootId,
      action_id: actionId,
      state,
      applied: false,
      kicked: 0,
      restriction: restriction ?? null,
    };
  });

  const answer = (reply: FastifyReply, actionId: string, result: ApplyResult, kicked: number) => {
    switch (result.status) {
      case "applied":
        return reply.code(201).send({
          boot_id: bootId,
          action_id: actionId,
          state: "active",
          applied: true,
          kicked,
          restriction: result.restriction,
        } satisfies SshActionResponse);
      case "unchanged":
        return reply.code(200).send({
          boot_id: bootId,
          action_id: actionId,
          state: result.state,
          applied: false,
          kicked: 0,
          restriction: result.restriction ?? null,
        } satisfies SshActionResponse);
      case "conflict":
        return reply.code(409).send({ error: "action_id_conflict", reason: result.reason });
      case "invalid":
        return reply.code(400).send({ error: "invalid_request", reason: result.reason });
    }
  };

  app.put("/internal/ssh/blocks/:address", (request, reply) => {
    const address = addressFrom(request.params);
    const body = parse(sshBlockRequestSchema, request.body);
    if (deps.allowlist.has(address))
      throw new ControlError(400, "invalid_request", "address is allowlisted");
    const result = restrictions.apply("ssh_block", address, body.action_id, body.expires_at);
    // A new block also ends the address's open sessions.
    const kicked = result.status === "applied" ? deps.kick(address) : 0;
    return answer(reply, body.action_id, result, kicked);
  });

  app.delete("/internal/ssh/blocks/:address", (request) => ({
    boot_id: bootId,
    removed: restrictions.remove(addressFrom(request.params)),
  }));

  app.post("/internal/ssh/kick/:address", (request) => ({
    boot_id: bootId,
    kicked: deps.kick(addressFrom(request.params)),
  }));

  app.put("/internal/ssh/lockdown", (request, reply) => {
    const body = parse(sshLockdownRequestSchema, request.body);
    const result = restrictions.apply(
      "ssh_lockdown",
      LOCKDOWN_ADDRESS,
      body.action_id,
      body.expires_at,
    );
    return answer(reply, body.action_id, result, 0);
  });

  app.delete("/internal/ssh/lockdown", () => ({
    boot_id: bootId,
    removed: restrictions.remove(LOCKDOWN_ADDRESS),
  }));

  app.setErrorHandler(async (error, _request, reply) => {
    if (error instanceof ControlError)
      return reply
        .code(error.statusCode)
        .send(
          error.reason === undefined
            ? { error: error.code }
            : { error: error.code, reason: error.reason },
        );
    const status = (error as { statusCode?: unknown }).statusCode;
    const code = typeof status === "number" && status >= 400 && status < 500 ? status : 500;
    return reply.code(code).send({ error: code === 500 ? "internal_error" : "bad_request" });
  });
  app.setNotFoundHandler(async (_request, reply) => reply.code(404).send({ error: "not_found" }));
  return app;
}
