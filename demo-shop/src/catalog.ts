import { z } from "zod";

export interface Shop {
  readonly id: string;
  readonly name: string;
  readonly city: string;
  /** Price per black-and-white page, in paise (the API's `cents` are the smallest INR unit). */
  readonly price_per_page_cents: number;
  readonly color_surcharge_cents: number;
}

/** The QuillPrint test copy's fake print points on campus. Names and places are made up. */
export const SHOPS: readonly Shop[] = [
  {
    id: "shop-lantern",
    name: "Lantern Prints",
    city: "North Gate",
    price_per_page_cents: 150,
    color_surcharge_cents: 850,
  },
  {
    id: "shop-inkwell",
    name: "Inkwell Corner",
    city: "Library Road",
    price_per_page_cents: 125,
    color_surcharge_cents: 975,
  },
  {
    id: "shop-owl",
    name: "Night Owl Copies",
    city: "Hostel Block C",
    price_per_page_cents: 175,
    color_surcharge_cents: 725,
  },
  {
    id: "shop-paper",
    name: "Paper Moon Studio",
    city: "Main Market",
    price_per_page_cents: 200,
    color_surcharge_cents: 800,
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
