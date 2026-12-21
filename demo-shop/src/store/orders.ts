import { createHash, randomInt } from "node:crypto";

/** Letters and digits that can't be mistaken for each other (no 0/O, 1/I). */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const ORDER_ID_PATTERN = /^CK-[A-HJ-NP-Z2-9]{8}$/;

export const TEST_STATUSES = [
  "Order received",
  "Packed at the campus store",
  "Out for campus delivery",
  "Ready at the campus desk",
] as const;

/** A new test order ID such as `CK-7KQ2M9XA`. Nothing is stored: test orders are not real. */
export function newOrderId(pick: (max: number) => number = randomInt): string {
  let id = "";
  for (let i = 0; i < 8; i += 1) id += ALPHABET[pick(ALPHABET.length)] ?? "A";
  return `CK-${id}`;
}

/** The order ID typed into "track order", normalised, or undefined when it is not one. Pure. */
export function parseOrderId(input: string | undefined): string | undefined {
  const id = input?.trim().toUpperCase().slice(0, 32) ?? "";
  return ORDER_ID_PATTERN.test(id) ? id : undefined;
}

/** A simulated status for a test order ID: the same ID always shows the same status. Pure. */
export function simulatedStatus(orderId: string): (typeof TEST_STATUSES)[number] {
  const byte = createHash("sha256").update(orderId).digest()[0] ?? 0;
  return TEST_STATUSES[byte % TEST_STATUSES.length] ?? TEST_STATUSES[0];
}
