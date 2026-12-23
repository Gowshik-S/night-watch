import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SHOPS, findShop, orderSchema, priceCents } from "./catalog.js";
import { HttpError, TooManyRequestsError, validate } from "./http.js";
import { LoginGuard, loginKeys } from "./login-guard.js";
import {
  DEFAULT_WORK_COST,
  countPages,
  fileId,
  isPdf,
  simulatedWorkMs,
  type WorkCost,
} from "./pdf.js";
import { BusyError, TrySemaphore } from "./semaphore.js";
import { loginForm, registerForm } from "./store/auth-forms.js";
import { isFormRequest } from "./store/respond.js";
import { credentialsSchema, type Credentials, type UserStore } from "./users.js";

/** What `GET /health` reports besides `status`. */
export interface ShopHealth {
  readonly status: "ok" | "degraded";
  readonly [key: string]: unknown;
}

export interface RouteDeps {
  readonly users: UserStore;
  readonly uploadMaxBytes: number;
  /** Uploads handled at once; more get 503 before their body is read. */
  readonly maxConcurrentUploads?: number;
  readonly workCost?: WorkCost;
  readonly sleep?: (ms: number) => Promise<unknown>;
  /** The `/health` body: boot ID and request-log health. */
  readonly health?: () => ShopHealth;
  /** Counts failed logins per account and per visitor; a fresh one by default. */
  readonly loginGuard?: LoginGuard;
  /** The request's visitor ID; the client address when it is unknown. */
  readonly visitorOf?: (request: FastifyRequest) => string | undefined;
}

export const DEFAULT_MAX_CONCURRENT_UPLOADS = 8;

/**
 * Takes an upload slot before the body is read, or answers 503. The slot is freed when the
 * response is sent or the connection closes, whichever comes first.
 */
function uploadSlot(uploads: TrySemaphore) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const release = uploads.tryAcquire();
    if (release === undefined) throw new BusyError();
    reply.raw.once("close", release);
    request.raw.once("close", release);
    reply.raw.once("finish", release);
  };
}

/**
 * Password checks for one request, refused with 429 once its account or its visitor has had too
 * many failed logins in the guard's window. Only failures are counted.
 */
function guardedVerify(
  users: UserStore,
  guard: LoginGuard,
  visitorId: string,
): Pick<UserStore, "verify"> {
  return {
    async verify(credentials: Credentials): Promise<boolean> {
      const keys = loginKeys(credentials.username, visitorId);
      const admission = guard.check(keys);
      if (!admission.allowed) throw new TooManyRequestsError(admission.retryAfterSeconds);
      const ok = await users.verify(credentials);
      if (!ok) guard.fail(keys);
      return ok;
    },
  };
}

/** The public shop API. */
export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const sleep = deps.sleep ?? delay;
  const workCost = deps.workCost ?? DEFAULT_WORK_COST;
  const uploads = new TrySemaphore(deps.maxConcurrentUploads ?? DEFAULT_MAX_CONCURRENT_UPLOADS);
  const health = deps.health ?? ((): ShopHealth => ({ status: "ok" }));
  const loginGuard = deps.loginGuard ?? new LoginGuard();
  const loginUsers = (request: FastifyRequest) =>
    guardedVerify(deps.users, loginGuard, deps.visitorOf?.(request) ?? request.ip);

  app.addContentTypeParser(
    "application/pdf",
    { parseAs: "buffer", bodyLimit: deps.uploadMaxBytes },
    (_request, body, done) => {
      done(null, body);
    },
  );

  app.get("/health", () => health());

  app.get("/shops", () => ({ shops: SHOPS }));

  // The sign-in and sign-up forms post here too, and get HTML pages with the same statuses.
  app.post("/auth/register", async (request, reply) => {
    if (isFormRequest(request.headers)) return registerForm(request, reply, deps.users);
    const credentials = validate(credentialsSchema, request.body);
    if (!(await deps.users.register(credentials))) throw new HttpError(409, "username_taken");
    return reply.code(201).send({ username: credentials.username });
  });

  app.post("/auth/login", async (request, reply) => {
    const users = loginUsers(request);
    if (isFormRequest(request.headers)) return loginForm(request, reply, users);
    const credentials = validate(credentialsSchema, request.body);
    if (!(await users.verify(credentials))) throw new HttpError(401, "invalid_credentials");
    // A fake session token: nothing checks it, it only makes the journey look real.
    return { token: randomBytes(24).toString("hex") };
  });

  app.post(
    "/upload",
    { bodyLimit: deps.uploadMaxBytes, onRequest: uploadSlot(uploads) },
    async (request, reply) => {
      const body = request.body;
      if (!Buffer.isBuffer(body) || !isPdf(body)) throw new HttpError(415, "pdf_required");
      // The expensive part: work grows with the file size, up to a cap.
      await sleep(simulatedWorkMs(body.length, workCost));
      return reply
        .code(201)
        .send({ file_id: fileId(body), pages: countPages(body), bytes: body.length });
    },
  );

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
