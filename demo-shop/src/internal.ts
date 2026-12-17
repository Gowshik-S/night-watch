import { createHash, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import {
  identifierSchema,
  limitRequestSchema,
  type ActionStateResponse,
  type LimitListResponse,
} from "@night-watch/shared";
import { z } from "zod";
import type { DecoyKeyStore } from "./decoy-keys.js";
import { HttpError, harden, validate } from "./http.js";
import { registerDecoyKeyRoutes } from "./internal-decoy.js";
import type { LimitStore } from "./limits.js";

export interface InternalAppDeps {
  readonly limits: LimitStore;
  readonly token: string;
  /** This demo-shop process's boot ID, so the Responder can tell when the shop restarted. */
  readonly bootId: string;
  readonly logger?: FastifyServerOptions["logger"];
  /** Phase 5: the decoy key; when set, `/internal/decoy-key` is served too. */
  readonly decoyKeys?: DecoyKeyStore;
}

const visitorParams = z.strictObject({ visitorId: identifierSchema });
const actionParams = z.strictObject({ actionId: identifierSchema });

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Compares a bearer token with the expected one in constant time (both are hashed first). */
export function tokenMatches(authorization: string | undefined, expected: string): boolean {
  const prefix = "Bearer ";
  const given =
    authorization?.startsWith(prefix) === true ? authorization.slice(prefix.length) : "";
  return timingSafeEqual(digest(given), digest(expected)) && given !== "";
}

/**
 * The internal-only limits API the Responder calls. It listens on its own port, never published
 * to the host (in Docker, only on the `control` network), and every request must carry
 * `Authorization: Bearer <NW_INTERNAL_TOKEN>`. Every answer carries the shop's `boot_id`.
 */
export function buildInternalApp(deps: InternalAppDeps): FastifyInstance {
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 4096, trustProxy: false });
  const { bootId } = deps;

  app.addHook("onRequest", (request, _reply, done) => {
    done(
      tokenMatches(request.headers.authorization, deps.token)
        ? undefined
        : new HttpError(401, "unauthorized"),
    );
  });

  app.get("/internal/limits", (): LimitListResponse => ({
    boot_id: bootId,
    limits: deps.limits.list(),
  }));

  app.get("/internal/limits/by-action/:actionId", (request): ActionStateResponse => {
    const { actionId } = validate(actionParams, request.params);
    const { state, limit } = deps.limits.byAction(actionId);
    return { boot_id: bootId, action_id: actionId, state, applied: false, limit: limit ?? null };
  });

  app.put("/internal/limits/:visitorId", async (request, reply) => {
    const { visitorId } = validate(visitorParams, request.params);
    const body = validate(limitRequestSchema, request.body);
    const result = deps.limits.apply(visitorId, body);
    switch (result.status) {
      case "applied": {
        request.log.info(
          { visitorId, actionId: result.limit.action_id, kind: result.limit.kind },
          "limit applied",
        );
        const created: ActionStateResponse = {
          boot_id: bootId,
          action_id: body.action_id,
          state: "active",
          applied: true,
          limit: result.limit,
        };
        return reply.code(201).send(created);
      }
      case "unchanged": {
        const same: ActionStateResponse = {
          boot_id: bootId,
          action_id: body.action_id,
          state: result.state,
          applied: false,
          limit: result.limit ?? null,
        };
        return reply.code(200).send(same);
      }
      case "conflict":
        return reply.code(409).send({ error: "action_id_conflict", reason: result.reason });
      case "invalid":
        return reply.code(400).send({ error: "invalid_request", reason: result.reason });
    }
  });

  app.delete("/internal/limits/:visitorId", (request) => {
    const { visitorId } = validate(visitorParams, request.params);
    return { boot_id: bootId, removed: deps.limits.remove(visitorId) };
  });

  if (deps.decoyKeys !== undefined) registerDecoyKeyRoutes(app, deps.decoyKeys, bootId);
  harden(app);
  return app;
}
