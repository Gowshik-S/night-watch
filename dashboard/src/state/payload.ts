/**
 * Total readers for event payloads: a missing or mistyped field reads as `null` (or an empty list),
 * so a payload from a newer or older agent can never crash the screen.
 */
export type Payload = Readonly<Record<string, unknown>>;

export function text(data: Payload, key: string): string | null {
  const value = data[key];
  if (typeof value === "string") return value.trim() === "" ? null : value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function num(data: Payload, key: string): number | null {
  const value = data[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function bool(data: Payload, key: string): boolean | null {
  const value = data[key];
  return typeof value === "boolean" ? value : null;
}

export function list(data: Payload, key: string): string[] {
  const value = data[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** The first non-null reading of several candidate keys, for payloads that name a field two ways. */
export function firstText(data: Payload, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = text(data, key);
    if (value !== null) return value;
  }
  return null;
}

/** A plain object from unknown JSON; anything else becomes an empty payload. */
export function asPayload(value: unknown): Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Payload)
    : {};
}
