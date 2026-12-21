import type { FastifyReply, FastifyRequest } from "fastify";
import { cartCount, parseCart } from "./cart.js";
import type { SafeHtml } from "./html.js";
import { page } from "./layout.js";

export const HTML_TYPE = "text/html; charset=utf-8";
export const FORM_TYPE = "application/x-www-form-urlencoded";

type Headers = FastifyRequest["headers"];

function headerText(value: string | undefined): string {
  return (value ?? "").toLowerCase();
}

/** True for a body sent by an HTML form. */
export function isFormRequest(headers: Headers): boolean {
  return headerText(headers["content-type"]).startsWith(FORM_TYPE);
}

/** True when the client is a browser that should get an HTML page rather than JSON. */
export function wantsHtml(headers: Headers): boolean {
  return isFormRequest(headers) || headerText(headers.accept).includes("text/html");
}

/** Parses an HTML form body. Repeated fields keep their last value. Pure. */
export function parseForm(body: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(body));
}

/** The first string in a query value (Fastify gives arrays for repeated keys), or "". */
export function firstString(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return "";
}

/** Renders a whole store page for this request (its cart count included). */
export function renderPage(request: FastifyRequest, title: string, body: SafeHtml): string {
  return page({ title, body, cartCount: cartCount(parseCart(request.headers.cookie)) });
}

export function sendPage(
  request: FastifyRequest,
  reply: FastifyReply,
  title: string,
  body: SafeHtml,
  status = 200,
): FastifyReply {
  return reply
    .code(status)
    .type(HTML_TYPE)
    .send(renderPage(request, title, body));
}
