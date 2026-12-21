import type { RequestLogLine } from "@night-watch/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildShopApp } from "../app.js";
import { DecoyKeyStore } from "../decoy-keys.js";
import { ASSET_CACHE_CONTROL, PAGE_CSP } from "../http.js";
import { LimitStore } from "../limits.js";
import { PublicMode } from "../public-mode.js";
import type { UnsequencedLine } from "../request-log.js";
import { UserStore } from "../users.js";
import { CART_COOKIE } from "./cart.js";
import { FOOTER_NOTICE } from "./layout.js";
import { ORDER_ID_PATTERN } from "./orders.js";
import { PRODUCTS } from "./products.js";

const BOOT = "0123456789abcdef";
const BROWSER = {
  accept: "text/html,application/xhtml+xml",
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0",
};
const FORM = { ...BROWSER, "content-type": "application/x-www-form-urlencoded" };

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(options: { publicMode?: PublicMode; users?: UserStore } = {}) {
  const lines: RequestLogLine[] = [];
  const app = buildShopApp({
    limits: new LimitStore({ slowDownMax: 2, slowDownWindowMs: 60_000 }),
    bootId: BOOT,
    users: options.users ?? (await UserStore.create()),
    uploadMaxBytes: 64 * 1024,
    decoyKeys: new DecoyKeyStore(),
    publicMode: options.publicMode,
    requestLog: {
      write: (line: UnsequencedLine) => {
        const full = { ...line, boot_id: BOOT, seq: lines.length };
        lines.push(full);
        return full;
      },
    },
  });
  apps.push(app);
  return { app, lines };
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

/** Store pages every visitor can open with a plain GET. */
const PAGES = [
  "/",
  "/catalogue",
  "/catalogue?category=calculators",
  "/catalogue?q=lab+coat",
  `/product/${PRODUCTS[0]?.id ?? ""}`,
  "/cart",
  "/track",
  "/track?order=CK-ABCDEFGH",
  "/signin",
  "/signup",
  "/print",
  "/about",
  "/contact",
  "/privacy",
  "/terms",
];

/** Input names and types that would collect payment, bank, identity or contact details. */
const SENSITIVE_FIELD =
  /name="[^"]*(card|cvv|cvc|expiry|iban|ifsc|bank|account|upi|aadhaar|pan|passport|email|phone|mobile|address)[^"]*"|type="(email|tel)"/i;

describe("CampusKart pages", () => {
  it("serves every page as HTML with the footer notice, a page CSP and nothing external", async () => {
    const { app } = await setup();
    for (const url of PAGES) {
      const res = await app.inject({ method: "GET", url, headers: BROWSER });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers["content-type"], url).toBe("text/html; charset=utf-8");
      expect(res.headers["content-security-policy"], url).toBe(PAGE_CSP);
      expect(res.headers["cache-control"], url).toBe("no-store");
      expect(res.body, url).toContain(FOOTER_NOTICE);
      expect(res.body, url).toContain("CampusKart");
      // No CDN, font, tracker or other site: no absolute or protocol-relative URL at all.
      expect(res.body, url).not.toMatch(/https?:|(src|href|action)="\/\//i);
      expect(res.body, url).not.toMatch(SENSITIVE_FIELD);
      expect(res.body, url).not.toContain("<style");
      expect(res.body, url).not.toMatch(/<script>|\son[a-z]+="/i);
    }
  });

  it("shows the notice on the 404 page and error pages too", async () => {
    const { app } = await setup();
    const missing = await app.inject({ method: "GET", url: "/no-such-page", headers: BROWSER });
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toContain("Page not found");
    expect(missing.body).toContain(FOOTER_NOTICE);
    const product = await app.inject({ method: "GET", url: "/product/nope", headers: BROWSER });
    expect(product.statusCode).toBe(404);
    expect(product.body).toContain(FOOTER_NOTICE);
    const bad = await app.inject({ method: "POST", url: "/cart", headers: FORM, payload: "x=1" });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain(FOOTER_NOTICE);
  });

  it("keeps JSON 404s for API clients", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/no-such-page" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not_found" });
  });

  it("serves its static files from this origin, cacheable", async () => {
    const { app } = await setup();
    for (const [url, type] of [
      ["/assets/site.css", "text/css"],
      ["/assets/print.js", "text/javascript"],
      ["/favicon.svg", "image/svg+xml"],
      ["/favicon.ico", "image/svg+xml"],
      ["/robots.txt", "text/plain"],
    ] as const) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers["content-type"], url).toContain(type);
      expect(res.headers["cache-control"], url).toBe(ASSET_CACHE_CONTROL);
    }
    const css = await app.inject({ method: "GET", url: "/assets/site.css" });
    expect(css.body).not.toMatch(/@import|url\(|https?:/);
    const js = await app.inject({ method: "GET", url: "/assets/print.js" });
    expect(js.body).not.toMatch(/https?:|innerHTML/);
    expect(js.body).toContain('"/upload"');
  });

  it("filters the catalogue by search words and category", async () => {
    const { app } = await setup();
    const coats = await app.inject({ method: "GET", url: "/catalogue?q=LAB+coat" });
    expect(coats.body).toContain("Cotton lab coat");
    expect(coats.body).not.toContain("Campus backpack");
    const bags = await app.inject({ method: "GET", url: "/catalogue?category=bags&q=" });
    expect(bags.body).toContain("Campus backpack");
    expect(bags.body).not.toContain("Cotton lab coat");
    const none = await app.inject({ method: "GET", url: "/catalogue?q=zzzz" });
    expect(none.body).toContain("No products match");
    const escaped = await app.inject({
      method: "GET",
      url: `/catalogue?q=${encodeURIComponent('<script>"x')}&q=second`,
    });
    expect(escaped.body).toContain("&lt;script&gt;&quot;x");
    expect(escaped.body).not.toContain("<script>");
  });
});

describe("cart and test checkout", () => {
  async function addToCart(app: FastifyInstance, cookie: string, fields: Record<string, string>) {
    const res = await app.inject({
      method: "POST",
      url: "/cart",
      headers: { ...FORM, cookie },
      payload: form(fields),
    });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe("/cart");
    const setCookie = String(res.headers["set-cookie"]);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    return setCookie.split(";")[0] ?? "";
  }

  it("adds, updates and removes items, then places a test order with no payment step", async () => {
    const { app } = await setup();
    let cookie = await addToCart(app, "", { action: "add", product: "gel-pens-10" });
    cookie = await addToCart(app, cookie, { action: "add", product: "lab-coat-cotton", qty: "2" });
    expect(cookie).toBe(`${CART_COOKIE}=gel-pens-10:1~lab-coat-cotton:2`);
    cookie = await addToCart(app, cookie, { action: "update", product: "gel-pens-10", qty: "3" });
    cookie = await addToCart(app, cookie, { action: "remove", product: "lab-coat-cotton" });
    expect(cookie).toBe(`${CART_COOKIE}=gel-pens-10:3`);

    const cart = await app.inject({ method: "GET", url: "/cart", headers: { ...BROWSER, cookie } });
    expect(cart.body).toContain("Smooth gel pens");
    expect(cart.body).toContain("₹447");
    expect(cart.body).toContain("Place test order");
    expect(cart.body).toContain('<span class="badge">3</span>');

    const order = await app.inject({
      method: "POST",
      url: "/checkout",
      headers: { ...FORM, cookie },
      payload: "",
    });
    expect(order.statusCode).toBe(200);
    expect(order.body).toContain("Test order placed");
    expect(order.body).not.toMatch(SENSITIVE_FIELD);
    const id = /CK-[A-Z0-9]{8}/.exec(order.body)?.[0] ?? "";
    expect(id).toMatch(ORDER_ID_PATTERN);
    expect(String(order.headers["set-cookie"])).toContain("Max-Age=0");

    const tracked = await app.inject({ method: "GET", url: `/track?order=${id.toLowerCase()}` });
    expect(tracked.body).toContain(id);
    expect(tracked.body).toContain("simulated");
  });

  it("sends an empty checkout back to the cart", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "POST", url: "/checkout", headers: BROWSER });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe("/cart");
  });

  it("explains a malformed order number", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/track?order=12345" });
    expect(res.body).toContain("does not look like a CampusKart order number");
  });

  it("marks the cart cookie Secure in public mode", async () => {
    const { app } = await setup({ publicMode: PublicMode.from("127.0.0.1", "s".repeat(32)) });
    const res = await app.inject({
      method: "POST",
      url: "/cart",
      headers: FORM,
      payload: form({ action: "add", product: "gel-pens-10" }),
    });
    expect(String(res.headers["set-cookie"])).toContain("; Secure");
  });
});

describe("sign-up and sign-in forms", () => {
  const password = ["form", "test", "only"].join("-");

  it("signs up without an email and signs in, with the API's statuses and no password echoed or logged", async () => {
    const { app, lines } = await setup();
    const post = (url: string, fields: Record<string, string>) =>
      app.inject({ method: "POST", url, headers: FORM, payload: form(fields) });

    const created = await post("/auth/register", { username: "student_1", password });
    expect(created.statusCode).toBe(201);
    expect(created.body).toContain("Account created");
    expect((await post("/auth/register", { username: "student_1", password })).statusCode).toBe(
      409,
    );
    const invalid = await post("/auth/register", { username: "<b>", password: "short" });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain("<b>");

    const ok = await post("/auth/login", { username: "student_1", password });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("Welcome back, student_1");
    const wrong = await post("/auth/login", { username: "student_1", password: `${password}x` });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.body).toContain("Wrong username or password");
    expect(wrong.body).toContain('value="student_1"');
    expect((await post("/auth/login", { username: "x" })).statusCode).toBe(400);

    for (const res of [created, ok, wrong]) expect(res.body).not.toContain(password);
    expect(JSON.stringify(lines)).not.toContain(password);
    // Password guessing through the form looks the same in the log as through the API.
    expect(lines.filter((l) => l.path === "/auth/login").map((l) => l.status)).toEqual([
      200, 401, 400,
    ]);
  });

  it("answers a busy form submission with an HTML page", async () => {
    const { app } = await setup({ users: await UserStore.create(10, 1) });
    const results = await Promise.all(
      ["one1", "two2", "three"].map((username) =>
        app.inject({
          method: "POST",
          url: "/auth/register",
          headers: FORM,
          payload: form({ username, password }),
        }),
      ),
    );
    const busy = results.find((res) => res.statusCode === 503);
    expect(busy?.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(busy?.body).toContain("busy");
    expect(busy?.body).toContain(FOOTER_NOTICE);
  });
});
