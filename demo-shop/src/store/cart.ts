import { z } from "zod";
import { findProduct, type Product } from "./products.js";

/** The cart lives only in this cookie: product IDs and quantities, nothing about the visitor. */
export const CART_COOKIE = "ck_cart";
export const MAX_QTY = 10;
export const MAX_LINES = 20;
/** One week. */
export const CART_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export interface CartEntry {
  readonly productId: string;
  readonly qty: number;
}

export type Cart = readonly CartEntry[];

export interface CartLine {
  readonly product: Product;
  readonly qty: number;
  readonly totalPaise: number;
}

/** The value of one cookie in a `Cookie` header, or undefined. Pure. */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0 && part.slice(0, separator).trim() === name)
      return part.slice(separator + 1).trim();
  }
  return undefined;
}

/**
 * Reads the cart cookie (`id:qty~id:qty`). Unknown products, bad quantities and repeats are
 * dropped, so a tampered cookie only ever yields a smaller valid cart. Pure.
 */
export function parseCart(cookieHeader: string | undefined): Cart {
  const raw = cookieValue(cookieHeader, CART_COOKIE);
  if (raw === undefined || raw === "") return [];
  const cart: CartEntry[] = [];
  for (const part of raw.split("~").slice(0, MAX_LINES)) {
    const [productId = "", qtyText = ""] = part.split(":");
    const qty = Number(qtyText);
    const valid = Number.isInteger(qty) && qty >= 1 && qty <= MAX_QTY;
    if (
      valid &&
      findProduct(productId) !== undefined &&
      !cart.some((e) => e.productId === productId)
    )
      cart.push({ productId, qty });
  }
  return cart;
}

export function serializeCart(cart: Cart): string {
  return cart.map((entry) => `${entry.productId}:${String(entry.qty)}`).join("~");
}

/** The `Set-Cookie` value that stores the cart (or clears it when empty). */
export function cartCookie(cart: Cart, secure: boolean): string {
  const value = serializeCart(cart);
  const maxAge = value === "" ? 0 : CART_MAX_AGE_SECONDS;
  const flags = ["Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${String(maxAge)}`];
  if (secure) flags.push("Secure");
  return [`${CART_COOKIE}=${value}`, ...flags].join("; ");
}

export const cartFormSchema = z.strictObject({
  action: z.enum(["add", "update", "remove"]),
  product: z.string().min(1).max(64),
  qty: z.coerce.number().int().min(0).max(MAX_QTY).optional(),
});

export type CartForm = z.infer<typeof cartFormSchema>;

/** The cart after one form action; unknown products leave it unchanged. Pure. */
export function updateCart(cart: Cart, form: CartForm): Cart {
  if (findProduct(form.product) === undefined) return cart;
  const current = cart.find((entry) => entry.productId === form.product)?.qty ?? 0;
  const others = cart.filter((entry) => entry.productId !== form.product);
  let qty = 0;
  if (form.action === "add") qty = Math.min(MAX_QTY, current + (form.qty ?? 1));
  else if (form.action === "update") qty = form.qty ?? current;
  if (qty <= 0) return others;
  if (current === 0 && others.length >= MAX_LINES) return cart;
  const updated = { productId: form.product, qty };
  return current === 0
    ? [...others, updated]
    : cart.map((e) => (e.productId === form.product ? updated : e));
}

/** The cart's lines with their products and totals. Pure. */
export function cartLines(cart: Cart): readonly CartLine[] {
  return cart.flatMap((entry) => {
    const product = findProduct(entry.productId);
    return product === undefined
      ? []
      : [{ product, qty: entry.qty, totalPaise: product.pricePaise * entry.qty }];
  });
}

export function cartTotalPaise(lines: readonly CartLine[]): number {
  return lines.reduce((sum, line) => sum + line.totalPaise, 0);
}

export function cartCount(cart: Cart): number {
  return cart.reduce((sum, entry) => sum + entry.qty, 0);
}
