import { z } from "zod";
import { identifierSchema, isoTimestampSchema } from "./common.js";
import { bootIdSchema } from "./request-log.js";

/** `slow_down` rate-limits a visitor; `trap` marks it for the trap (routed in phase 5). */
export const LIMIT_KINDS = ["slow_down", "trap"] as const;
export type LimitKind = (typeof LIMIT_KINDS)[number];

/** Longest a limit may last. Every limit expires. */
export const MAX_LIMIT_DURATION_MS = 24 * 60 * 60 * 1000;

/** Body of `PUT /internal/limits/:visitorId`. */
export const limitRequestSchema = z.strictObject({
  /** Idempotency key: applying the same action_id twice is a no-op. */
  action_id: identifierSchema,
  kind: z.enum(LIMIT_KINDS),
  expires_at: isoTimestampSchema,
});

export type LimitRequest = z.infer<typeof limitRequestSchema>;

/** A limit the demo shop holds in memory. */
export const limitSchema = z.strictObject({
  visitor_id: identifierSchema,
  action_id: identifierSchema,
  kind: z.enum(LIMIT_KINDS),
  created_at: isoTimestampSchema,
  expires_at: isoTimestampSchema,
});

export type Limit = z.infer<typeof limitSchema>;

/**
 * What the demo shop knows about an action ID: `active` (its limit is in force), `expired` (its
 * time has passed), `removed` (deleted early), `replaced` (a newer action took over the visitor),
 * or `unknown` (never seen by this demo-shop process, for example after a restart).
 */
export const ACTION_STATES = ["active", "expired", "removed", "replaced", "unknown"] as const;
export type ActionState = (typeof ACTION_STATES)[number];

/** `GET /internal/limits`: the limits in force, and which demo-shop process holds them. */
export const limitListResponseSchema = z.strictObject({
  boot_id: bootIdSchema,
  limits: z.array(limitSchema),
});
export type LimitListResponse = z.infer<typeof limitListResponseSchema>;

/** `GET /internal/limits/by-action/:actionId`, and the body of a successful `PUT`. */
export const actionStateResponseSchema = z.strictObject({
  boot_id: bootIdSchema,
  action_id: identifierSchema,
  state: z.enum(ACTION_STATES),
  /** True only on the `PUT` that created the limit. */
  applied: z.boolean(),
  limit: limitSchema.nullable(),
});
export type ActionStateResponse = z.infer<typeof actionStateResponseSchema>;

/** Why an expiry is unacceptable, or undefined when it's in the future and within the maximum. */
export function expiryProblem(expiresAtMs: number, nowMs: number): string | undefined {
  if (expiresAtMs <= nowMs) return "expires_at must be in the future";
  if (expiresAtMs - nowMs > MAX_LIMIT_DURATION_MS) return "expires_at must be within 24 hours";
  return undefined;
}
