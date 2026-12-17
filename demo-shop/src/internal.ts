import { createHash, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { identifierSchema, limitRequestSchema } from "@night-watch/shared";
import { z } from "zod";
import { HttpError, harden, validate } from "./http.js";
import type { LimitStore } from "./limits.js";

export interface InternalAppDeps {
  readonly limits: LimitStore;
  readonly token: string;
  readonly logger?: FastifyServerOptions["logger"];
}

const paramsSchema = z.strictObject({ visitorId: identifierSchema });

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
 * to the host, and every request must carry `Authorization: Bearer <NW_INTERNAL_TOKEN>`.
 */
export function buildInternalApp(deps: InternalAppDeps): FastifyInstance {
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 4096, trustProxy: false });

  app.addHook("onRequest", (request, _reply, done) => {
    done(
      tokenMatches(request.headers.authorization, deps.token)
        ? undefined
        : new HttpError(401, "unauthorized"),
    );
  });

  app.get("/internal/limits", () => ({ limits: deps.limits.list() }));

  app.put("/internal/limits/:visitorId", async (request, reply) => {
    const { visitorId } = validate(paramsSchema, request.params);
    const result = deps.limits.apply(visitorId, validate(limitRequestSchema, request.body));
    switch (result.status) {
      case "applied":
        request.log.info(
          { visitorId, actionId: result.limit.action_id, kind: result.limit.kind },
          "limit applied",
        );
        return reply.code(201).send({ applied: true, limit: result.limit });
      case "unchanged":
        return reply.code(200).send({ applied: false, limit: result.limit ?? null });
      case "conflict":
        return reply.code(409).send({ error: "action_id_conflict", reason: result.reason });
      case "invalid":
        return reply.code(400).send({ error: "invalid_request", reason: result.reason });
    }
  });

  app.delete("/internal/limits/:visitorId", (request) => {
    const { visitorId } = validate(paramsSchema, request.params);
    return { removed: deps.limits.remove(visitorId) };
  });

  harden(app);
  return app;
}
