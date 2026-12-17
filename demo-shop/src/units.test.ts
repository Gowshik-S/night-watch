import { buildFakePdf } from "@night-watch/shared";
import { describe, expect, it } from "vitest";
import { SHOPS, findShop, orderSchema, priceCents } from "./catalog.js";
import { MIN_TOKEN_LENGTH, readConfig } from "./config.js";
import { HttpError, errorBody, statusOf, validate } from "./http.js";
import { MAX_PAGES, countPages, fileId, isPdf, simulatedWorkMs } from "./pdf.js";
import { addressFrom, classifyUserAgent, visitorIdFrom } from "./visitor.js";

describe("config", () => {
  it("has safe defaults", () => {
    const config = readConfig({});
    expect(config).toMatchObject({
      port: 3000,
      host: "0.0.0.0",
      internalHost: "127.0.0.1",
      internalPort: 3100,
      internalToken: undefined,
      logDir: "logs",
      logMaxFiles: 5,
      slowDownMax: 5,
    });
  });

  it("reads overrides and treats blank values as unset", () => {
    const token = "t".repeat(MIN_TOKEN_LENGTH);
    const config = readConfig({
      PORT: "8080",
      NW_INTERNAL_PORT: "9100",
      NW_INTERNAL_TOKEN: ` ${token} `,
      NW_LOG_DIR: "/tmp/nw",
      NW_UPLOAD_MAX_BYTES: "2048",
      HOST: " ",
    });
    expect(config).toMatchObject({
      port: 8080,
      internalPort: 9100,
      internalToken: token,
      logDir: "/tmp/nw",
      uploadMaxBytes: 2048,
      host: "0.0.0.0",
    });
  });

  it("ignores a token that is too short and rejects bad numbers", () => {
    expect(readConfig({ NW_INTERNAL_TOKEN: "short" }).internalToken).toBeUndefined();
    expect(() => readConfig({ NW_LOG_MAX_FILES: "0" })).toThrow();
    expect(() => readConfig({ NW_SLOW_DOWN_MAX: "many" })).toThrow();
  });
});

describe("visitor headers", () => {
  it("reads visitor IDs and addresses with fallbacks", () => {
    expect(visitorIdFrom("v-1a2b")).toBe("v-1a2b");
    expect(visitorIdFrom(["v-1", "v-2"])).toBe("v-1");
    expect(visitorIdFrom(undefined)).toBe("anonymous");
    expect(visitorIdFrom("  ")).toBe("anonymous");
    expect(visitorIdFrom("bad id\n")).toBe("invalid");
    expect(addressFrom("203.0.113.10")).toBe("203.0.113.10");
    expect(addressFrom(undefined)).toBe("direct");
  });

  it.each([
    [
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
      "browser",
    ],
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:131.0) Gecko/20100101 Firefox/131.0",
      "browser",
    ],
    ["curl/8.5.0", "script"],
    ["python-requests/2.32.3", "script"],
    ["Mozilla/5.0 (compatible; ExampleBot/1.0)", "script"],
    ["SomethingElse/1.0", "unknown"],
    ["", "unknown"],
    [undefined, "unknown"],
  ])("classifies %j as %s", (agent, expected) => {
    expect(classifyUserAgent(agent)).toBe(expected);
  });
});

describe("pdf", () => {
  it("checks the magic bytes", () => {
    expect(isPdf(buildFakePdf(1))).toBe(true);
    expect(isPdf(Buffer.from("%PD"))).toBe(false);
    expect(isPdf(Buffer.from("<html>%PDF-"))).toBe(false);
  });

  it("counts page objects but not the Pages tree", () => {
    expect(countPages(buildFakePdf(3))).toBe(3);
    expect(countPages(Buffer.from("%PDF-1.7 no pages"))).toBe(1);
    expect(countPages(buildFakePdf(MAX_PAGES + 5))).toBe(MAX_PAGES);
  });

  it("pads to a minimum size and hashes deterministically", () => {
    const pdf = buildFakePdf(2, 10_000);
    expect(pdf.length).toBeGreaterThanOrEqual(10_000);
    expect(fileId(pdf)).toBe(fileId(buildFakePdf(2, 10_000)));
    expect(fileId(pdf)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("simulates work proportional to size, with a cap", () => {
    expect(simulatedWorkMs(0)).toBe(0);
    expect(simulatedWorkMs(100 * 1024)).toBe(50);
    expect(simulatedWorkMs(1024 * 1024 * 1024)).toBe(2000);
    expect(simulatedWorkMs(4096, { msPerKib: 10, maxMs: 25 })).toBe(25);
  });
});

describe("catalog", () => {
  it("finds shops and prices orders", () => {
    const shop = SHOPS[0];
    expect(shop).toBeDefined();
    if (shop === undefined) return;
    expect(findShop(shop.id)).toBe(shop);
    expect(findShop("nope")).toBeUndefined();
    const order = orderSchema.parse({ shop_id: shop.id, pages: 10, copies: 2 });
    expect(order).toMatchObject({ color: false, paper: "a4" });
    expect(priceCents(shop, order)).toBe(shop.price_per_page_cents * 20);
    const colorA3 = orderSchema.parse({
      shop_id: shop.id,
      pages: 1,
      copies: 1,
      color: true,
      paper: "a3",
    });
    expect(priceCents(shop, colorA3)).toBe(
      (shop.price_per_page_cents + shop.color_surcharge_cents) * 2,
    );
  });

  it("rejects bad orders", () => {
    expect(orderSchema.safeParse({ shop_id: "x", pages: 0, copies: 1 }).success).toBe(false);
    expect(orderSchema.safeParse({ shop_id: "x", pages: 1, copies: 1, extra: true }).success).toBe(
      false,
    );
  });
});

describe("http helpers", () => {
  it("maps errors to statuses", () => {
    expect(statusOf(new HttpError(409, "conflict"))).toBe(409);
    expect(statusOf({ statusCode: 413 })).toBe(413);
    expect(statusOf({ statusCode: 200 })).toBe(500);
    expect(statusOf({ statusCode: "400" })).toBe(500);
    expect(statusOf(new Error("boom"))).toBe(500);
    expect(statusOf(null)).toBe(500);
  });

  it("builds bodies that never leak internals", () => {
    expect(errorBody(new Error("secret detail"), 500)).toEqual({ error: "internal_error" });
    expect(errorBody({ statusCode: 413 }, 413)).toEqual({ error: "payload_too_large" });
    expect(errorBody({ statusCode: 418 }, 418)).toEqual({ error: "request_failed" });
    expect(errorBody(new HttpError(401, "invalid_credentials"), 401)).toEqual({
      error: "invalid_credentials",
    });
  });

  it("validates with readable issues", () => {
    expect(validate(orderSchema.shape.pages, 3)).toBe(3);
    try {
      validate(orderSchema, { shop_id: "x" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      expect(errorBody(error, 400)).toMatchObject({
        error: "invalid_request",
        details: expect.arrayContaining([expect.objectContaining({ path: "pages" })]) as unknown,
      });
    }
  });
});
