import type { FastifyInstance } from "fastify";
import { decoyKeyRequestSchema, type DecoyKeyState } from "@night-watch/shared";
import type { DecoyKeyStore } from "./decoy-keys.js";
import { validate } from "./http.js";

/** Room for the active key and up to 100 retired ones. */
export const DECOY_KEY_BODY_LIMIT = 16 * 1024;

/**
 * The internal decoy-key endpoints (same port, token and network as the limits API):
 * `GET /internal/decoy-key` says which key the shop serves; `PUT` sets the key the agents issued.
 */
export function registerDecoyKeyRoutes(
  app: FastifyInstance,
  keys: DecoyKeyStore,
  bootId: string,
): void {
  app.get("/internal/decoy-key", (): DecoyKeyState => keys.state(bootId, false));

  app.put("/internal/decoy-key", { bodyLimit: DECOY_KEY_BODY_LIMIT }, async (request, reply) => {
    const body = validate(decoyKeyRequestSchema, request.body);
    const result = keys.apply(body);
    if (result === "conflict")
      return reply
        .code(409)
        .send({ error: "action_id_conflict", reason: "action_id already used for another key" });
    if (result === "applied") request.log.info({ actionId: body.action_id }, "decoy key replaced");
    return reply
      .code(result === "applied" ? 201 : 200)
      .send(keys.state(bootId, result === "applied"));
  });
}
