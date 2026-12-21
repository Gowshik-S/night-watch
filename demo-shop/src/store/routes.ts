import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SHOPS } from "../catalog.js";
import { ASSETS } from "./assets.js";
import { cartCookie, cartFormSchema, cartLines, parseCart, updateCart } from "./cart.js";
import type { SafeHtml } from "./html.js";
import { STORE_NAME } from "./layout.js";
import { newOrderId, parseOrderId, simulatedStatus } from "./orders.js";
import {
  ABOUT_BODY,
  CONTACT_BODY,
  NOT_FOUND_BODY,
  PRIVACY_BODY,
  TERMS_BODY,
  errorBodyHtml,
  signInBody,
  signUpBody,
} from "./pages-info.js";
import {
  cartBody,
  catalogueBody,
  homeBody,
  orderPlacedBody,
  printBody,
  productBody,
  trackBody,
} from "./pages-shop.js";
import {
  MAX_QUERY_CHARS,
  featuredProducts,
  findCategory,
  findProduct,
  searchProducts,
} from "./products.js";
import { FORM_TYPE, firstString, parseForm, renderPage, sendPage } from "./respond.js";

export interface StoreDeps {
  /** Adds `Secure` to the cart cookie (the public site is HTTPS only). */
  readonly secureCookies?: boolean;
}

const STATIC_PAGES: readonly (readonly [string, string, SafeHtml])[] = [
  ["/about", "About", ABOUT_BODY],
  ["/contact", "Contact", CONTACT_BODY],
  ["/privacy", "Privacy", PRIVACY_BODY],
  ["/terms", "Terms", TERMS_BODY],
  ["/signin", "Sign in", signInBody()],
  ["/signup", "Create a test account", signUpBody()],
  ["/print", "Print your notes", printBody(SHOPS)],
];

type Query = Record<string, unknown>;

function query(request: FastifyRequest): Query {
  return (request.query ?? {}) as Query;
}

/** The HTML 404 page. */
export function notFoundPage(request: FastifyRequest): string {
  return renderPage(request, "Page not found", NOT_FOUND_BODY);
}

/** The HTML page for an error status. */
export function errorPage(request: FastifyRequest, status: number): string {
  return renderPage(request, "Sorry", errorBodyHtml(status));
}

function catalogue(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  const q = firstString(query(request).q).slice(0, MAX_QUERY_CHARS);
  const category = findCategory(firstString(query(request).category));
  const products = searchProducts(q, category?.id);
  const title = category?.name ?? "Shop";
  return sendPage(request, reply, title, catalogueBody({ query: q, category, products }));
}

function product(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
  const found = findProduct(request.params.id);
  if (found === undefined) return sendPage(request, reply, "Page not found", NOT_FOUND_BODY, 404);
  return sendPage(request, reply, found.name, productBody(found));
}

function changeCart(secure: boolean) {
  return (request: FastifyRequest, reply: FastifyReply): FastifyReply => {
    const form = cartFormSchema.safeParse(request.body);
    if (!form.success) return sendPage(request, reply, "Sorry", errorBodyHtml(400), 400);
    const cart = updateCart(parseCart(request.headers.cookie), form.data);
    return reply.header("set-cookie", cartCookie(cart, secure)).redirect("/cart", 303);
  };
}

function checkout(secure: boolean) {
  return (request: FastifyRequest, reply: FastifyReply): FastifyReply => {
    const lines = cartLines(parseCart(request.headers.cookie));
    if (lines.length === 0) return reply.redirect("/cart", 303);
    const orderId = newOrderId();
    reply.header("set-cookie", cartCookie([], secure));
    return sendPage(request, reply, "Test order placed", orderPlacedBody(orderId, lines));
  };
}

function track(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  const input = firstString(query(request).order).trim().slice(0, 32);
  const orderId = parseOrderId(input);
  const status = orderId === undefined ? undefined : simulatedStatus(orderId);
  return sendPage(request, reply, "Track your order", trackBody({ input, orderId, status }));
}

/**
 * The QuillPrint test copy's HTML pages, served next to the JSON API the traffic patterns and agents use. Form
 * bodies are parsed as plain fields (never logged); there is no payment step and no field that asks
 * for card, bank or identity details.
 */
export function registerStoreRoutes(app: FastifyInstance, deps: StoreDeps = {}): void {
  const secure = deps.secureCookies ?? false;
  app.addContentTypeParser(FORM_TYPE, { parseAs: "string" }, (_request, body, done) => {
    done(null, parseForm(body as string));
  });

  app.get("/", (request, reply) =>
    sendPage(request, reply, STORE_NAME, homeBody(featuredProducts())),
  );
  app.get("/catalogue", catalogue);
  app.get("/product/:id", product);
  app.get("/cart", (request, reply) =>
    sendPage(request, reply, "Your cart", cartBody(cartLines(parseCart(request.headers.cookie)))),
  );
  app.post("/cart", changeCart(secure));
  app.post("/checkout", checkout(secure));
  app.get("/track", track);
  for (const [path, title, body] of STATIC_PAGES)
    app.get(path, (request, reply) => sendPage(request, reply, title, body));
  for (const [path, asset] of Object.entries(ASSETS))
    app.get(path, (_request, reply) => reply.type(asset.type).send(asset.body));
}
