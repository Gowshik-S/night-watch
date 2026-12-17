import { z } from "zod";

/**
 * A short identifier that is safe to log and use as a map key: letters, digits and `._:-`.
 * Visitor IDs, address groups and action IDs all use it.
 */
export const IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

export const identifierSchema = z
  .string()
  .regex(IDENTIFIER_PATTERN, "must be 1-64 of A-Z a-z 0-9 . _ : -");

/** An ISO 8601 UTC timestamp such as `2026-01-01T00:00:00.000Z`. */
export const isoTimestampSchema = z.iso.datetime();
