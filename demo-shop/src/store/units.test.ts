import { describe, expect, it } from "vitest";
import {
  CART_COOKIE,
  MAX_LINES,
  MAX_QTY,
  cartCount,
  cookieValue,
  parseCart,
  updateCart,
} from "./cart.js";
import { escapeHtml, html, trusted } from "./html.js";
import { newOrderId, parseOrderId, simulatedStatus, TEST_STATUSES } from "./orders.js";
import { CATEGORIES, PRODUCTS, featuredProducts, formatInr, searchProducts } from "./products.js";
import { firstString, isFormRequest, parseForm, wantsHtml } from "./respond.js";

describe("html", () => {
  it("escapes interpolated values but not SafeHtml", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
    );
    const out = html`<p>${"<b>"}${trusted("<i>ok</i>")}${[1, "&"]}${false}${null}${undefined}</p>`;
    expect(out.toString()).toBe("<p>&lt;b&gt;<i>ok</i>1&amp;</p>");
  });
});

describe("products", () => {
  it("has a product in every category, featured products and unique IDs", () => {
    for (const category of CATEGORIES)
      expect(
        PRODUCTS.some((p) => p.category === category.id),
        category.id,
      ).toBe(true);
    expect(new Set(PRODUCTS.map((p) => p.id)).size).toBe(PRODUCTS.length);
    expect(featuredProducts().length).toBeGreaterThan(3);
  });

  it("searches every word, case-insensitively, within a category", () => {
    expect(searchProducts("SOFT binding").map((p) => p.id)).toEqual(["soft-binding-report"]);
    expect(searchProducts("", "photos")).toHaveLength(2);
    expect(searchProducts("colour", "printing").map((p) => p.id)).toContain("colour-page");
    expect(searchProducts("lab", "photos")).toEqual([]);
  });

  it("formats rupees with Indian digit groups", () => {
    expect(formatInr(0)).toBe("₹0");
    expect(formatInr(99_900)).toBe("₹999");
    expect(formatInr(119_500)).toBe("₹1,195");
    expect(formatInr(12_345_678_900)).toBe("₹12,34,56,789");
    expect(formatInr(12_345)).toBe("₹123.45");
    expect(formatInr(5)).toBe("₹0.05");
    expect(formatInr(-150)).toBe("-₹1.50");
  });
});

describe("cart cookie", () => {
  it("reads only valid entries from the cookie", () => {
    expect(cookieValue(undefined, CART_COOKIE)).toBeUndefined();
    expect(cookieValue("a=1; qp_cart=x; b=2", CART_COOKIE)).toBe("x");
    expect(cookieValue("qp_cart", CART_COOKIE)).toBeUndefined();
    expect(parseCart("other=1")).toEqual([]);
    expect(parseCart(`${CART_COOKIE}=`)).toEqual([]);
    expect(
      parseCart(
        `${CART_COOKIE}=gel-pens-5:2~nope:1~photos:x~gel-pens-5:5~clear-files-5:${String(MAX_QTY + 1)}~ruled-notebook:0~spiral-binding:1`,
      ),
    ).toEqual([
      { productId: "gel-pens-5", qty: 2 },
      { productId: "spiral-binding", qty: 1 },
    ]);
  });

  it("applies form actions, capping quantities and lines", () => {
    const cart = [{ productId: "gel-pens-5", qty: 9 }];
    expect(updateCart(cart, { action: "add", product: "gel-pens-5", qty: 5 })).toEqual([
      { productId: "gel-pens-5", qty: MAX_QTY },
    ]);
    expect(updateCart(cart, { action: "add", product: "missing" })).toBe(cart);
    expect(updateCart(cart, { action: "update", product: "gel-pens-5", qty: 0 })).toEqual([]);
    expect(updateCart(cart, { action: "update", product: "gel-pens-5" })).toEqual(cart);
    expect(updateCart(cart, { action: "remove", product: "gel-pens-5" })).toEqual([]);
    expect(updateCart(cart, { action: "update", product: "clear-files-5", qty: 2 })).toEqual([
      ...cart,
      { productId: "clear-files-5", qty: 2 },
    ]);
    const full = Array.from({ length: MAX_LINES }, (_, i) => ({
      productId: `p${String(i)}`,
      qty: 1,
    }));
    expect(updateCart(full, { action: "add", product: "gel-pens-5" })).toBe(full);
    expect(
      cartCount([
        { productId: "a", qty: 2 },
        { productId: "b", qty: 3 },
      ]),
    ).toBe(5);
  });
});

describe("test orders", () => {
  it("makes, parses and tracks order IDs", () => {
    const id = newOrderId();
    expect(parseOrderId(` ${id.toLowerCase()} `)).toBe(id);
    expect(newOrderId(() => 0)).toBe("QP-AAAAAAAA");
    expect(parseOrderId(undefined)).toBeUndefined();
    expect(parseOrderId("QP-0000OOOO")).toBeUndefined();
    expect(parseOrderId("CK-AAAAAAAA")).toBeUndefined();
    expect(TEST_STATUSES).toContain(simulatedStatus(id));
    expect(simulatedStatus(id)).toBe(simulatedStatus(id));
  });
});

describe("request helpers", () => {
  it("tells forms and browsers from API clients", () => {
    expect(
      isFormRequest({ "content-type": "application/x-www-form-urlencoded; charset=utf-8" }),
    ).toBe(true);
    expect(isFormRequest({ "content-type": "application/json" })).toBe(false);
    expect(wantsHtml({ accept: "text/html,*/*" })).toBe(true);
    expect(wantsHtml({ accept: "application/json, TEXT/HTML" })).toBe(true);
    expect(wantsHtml({})).toBe(false);
  });

  it("parses form bodies and query values", () => {
    expect(parseForm("a=1&b=x+y&a=2")).toEqual({ a: "2", b: "x y" });
    expect(firstString("x")).toBe("x");
    expect(firstString(["y", "z"])).toBe("y");
    expect(firstString([1])).toBe("");
    expect(firstString(undefined)).toBe("");
  });
});
