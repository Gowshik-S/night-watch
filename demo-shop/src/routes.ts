import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { SHOPS, findShop, orderSchema, priceCents } from "./catalog.js";
import { HttpError, validate } from "./http.js";
import {
  DEFAULT_WORK_COST,
  countPages,
  fileId,
  isPdf,
  simulatedWorkMs,
  type WorkCost,
} from "./pdf.js";
import { credentialsSchema, type UserStore } from "./users.js";

export interface RouteDeps {
  readonly users: UserStore;
  readonly uploadMaxBytes: number;
  readonly workCost?: WorkCost;
  readonly sleep?: (ms: number) => Promise<unknown>;
}

/** The public shop API. */
export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const sleep = deps.sleep ?? delay;
  const workCost = deps.workCost ?? DEFAULT_WORK_COST;

  app.addContentTypeParser(
    "application/pdf",
    { parseAs: "buffer", bodyLimit: deps.uploadMaxBytes },
    (_request, body, done) => {
      done(null, body);
    },
  );

  app.get("/health", () => ({ status: "ok" }));

  app.get("/shops", () => ({ shops: SHOPS }));

  app.post("/auth/register", async (request, reply) => {
    const credentials = validate(credentialsSchema, request.body);
    if (!(await deps.users.register(credentials))) throw new HttpError(409, "username_taken");
    return reply.code(201).send({ username: credentials.username });
  });

  app.post("/auth/login", async (request) => {
    const credentials = validate(credentialsSchema, request.body);
    if (!(await deps.users.verify(credentials))) throw new HttpError(401, "invalid_credentials");
    // A fake session token: nothing checks it, it only makes the journey look real.
    return { token: randomBytes(24).toString("hex") };
  });

  app.post("/upload", { bodyLimit: deps.uploadMaxBytes }, async (request, reply) => {
    const body = request.body;
    if (!Buffer.isBuffer(body) || !isPdf(body)) throw new HttpError(415, "pdf_required");
    // The expensive part: work grows with the file size, up to a cap.
    await sleep(simulatedWorkMs(body.length, workCost));
    return reply
      .code(201)
      .send({ file_id: fileId(body), pages: countPages(body), bytes: body.length });
  });

  app.post("/orders", async (request, reply) => {
    const order = validate(orderSchema, request.body);
    const shop = findShop(order.shop_id);
    if (shop === undefined) throw new HttpError(404, "shop_not_found");
    return reply.code(201).send({
      order_id: randomUUID(),
      shop_id: shop.id,
      total_cents: priceCents(shop, order),
      status: "received",
    });
  });
}
