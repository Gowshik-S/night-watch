import { z } from "zod";

export interface Shop {
  readonly id: string;
  readonly name: string;
  readonly city: string;
  /** Price per black-and-white page, in cents. */
  readonly price_per_page_cents: number;
  readonly color_surcharge_cents: number;
}

/** Fake shops. Names and cities are made up. */
export const SHOPS: readonly Shop[] = [
  {
    id: "shop-lantern",
    name: "Lantern Prints",
    city: "Ashford Vale",
    price_per_page_cents: 5,
    color_surcharge_cents: 10,
  },
  {
    id: "shop-inkwell",
    name: "Inkwell Corner",
    city: "Brightmoor",
    price_per_page_cents: 4,
    color_surcharge_cents: 12,
  },
  {
    id: "shop-owl",
    name: "Night Owl Copies",
    city: "Cobble Hill Town",
    price_per_page_cents: 6,
    color_surcharge_cents: 8,
  },
  {
    id: "shop-paper",
    name: "Paper Moon Studio",
    city: "Duskwater",
    price_per_page_cents: 7,
    color_surcharge_cents: 9,
  },
];

export function findShop(id: string): Shop | undefined {
  return SHOPS.find((shop) => shop.id === id);
}

export const PAPER_SIZES = ["a4", "a3", "letter"] as const;

export const orderSchema = z.strictObject({
  shop_id: z.string().min(1).max(64),
  pages: z.int().min(1).max(2000),
  copies: z.int().min(1).max(500),
  color: z.boolean().default(false),
  paper: z.enum(PAPER_SIZES).default("a4"),
});

export type OrderRequest = z.infer<typeof orderSchema>;

const PAPER_FACTOR: Readonly<Record<(typeof PAPER_SIZES)[number], number>> = {
  a4: 1,
  letter: 1,
  a3: 2,
};

/** Total price in cents for an order at a shop. */
export function priceCents(shop: Shop, order: OrderRequest): number {
  const perPage = shop.price_per_page_cents + (order.color ? shop.color_surcharge_cents : 0);
  return perPage * PAPER_FACTOR[order.paper] * order.pages * order.copies;
}
