import {
  MAX_RETIRED_DECOY_KEYS,
  decoyFor,
  decoyKeyId,
  findDecoyKeys,
  newDecoyKey,
  type DecoyKeyRequest,
  type DecoyKeyState,
} from "@night-watch/shared";

export type DecoyKeyApply = "applied" | "unchanged" | "conflict";

/**
 * The decoy key the shop serves in its fake config files, and the retired ones it still recognises.
 * In memory only: it starts with its own random key, and the agents push their current key (and the
 * retired ones) through the internal API, also again after a restart. Keys are fake and useless.
 */
export class DecoyKeyStore {
  private active: string;
  private actionId: string | null = null;
  /** Insertion order: the first keys are the oldest. */
  private readonly retired = new Set<string>();

  constructor(initial: string = newDecoyKey()) {
    decoyKeyId(initial);
    this.active = initial;
  }

  get key(): string {
    return this.active;
  }

  state(bootId: string, applied: boolean): DecoyKeyState {
    return {
      boot_id: bootId,
      key_id: decoyKeyId(this.active),
      action_id: this.actionId,
      retired: this.retired.size,
      applied,
    };
  }

  /** Serves `request.key` from now on and retires the old key. The same action again is a no-op. */
  apply(request: DecoyKeyRequest): DecoyKeyApply {
    if (request.action_id === this.actionId)
      return request.key === this.active ? "unchanged" : "conflict";
    for (const key of request.retired) this.retire(key);
    if (request.key === this.active) {
      this.actionId = request.action_id;
      return "unchanged";
    }
    this.retire(this.active);
    this.retired.delete(request.key);
    this.active = request.key;
    this.actionId = request.action_id;
    return "applied";
  }

  /** The short ID of the first current or retired key found in `texts`, or undefined. */
  match(texts: readonly (string | undefined)[]): string | undefined {
    for (const text of texts) {
      if (text === undefined || text === "") continue;
      for (const key of findDecoyKeys(text))
        if (key === this.active || this.retired.has(key)) return decoyKeyId(key);
    }
    return undefined;
  }

  private retire(key: string): void {
    if (key === this.active) this.retired.delete(key);
    this.retired.add(key);
    for (const oldest of this.retired) {
      if (this.retired.size <= MAX_RETIRED_DECOY_KEYS) break;
      this.retired.delete(oldest);
    }
  }
}

type HeaderValue = string | string[] | undefined;

const joined = (value: HeaderValue): string | undefined =>
  Array.isArray(value) ? value.join(" ") : value;

/** The places a key can arrive in before the body is read: auth headers and the query string. */
export function keyCarriers(headers: Record<string, HeaderValue>, url: string): string[] {
  const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
  return [joined(headers.authorization), joined(headers["x-api-key"]), query].filter(
    (text): text is string => text !== undefined && text !== "",
  );
}

/** A parsed JSON body as text to search; binary bodies (uploads) are skipped. */
export function bodyCarrier(body: unknown): string | undefined {
  if (typeof body === "string") return body;
  if (body === null || typeof body !== "object" || Buffer.isBuffer(body)) return undefined;
  return JSON.stringify(body);
}

/** The phase 5 fields of a request-log line: decoy hit, decoy key use, and trapped. */
export function decoyLogFields(path: string, keyId: string | undefined, trapped: boolean) {
  const decoy = decoyFor(path);
  return {
    ...(decoy === undefined ? {} : { decoy: true as const, decoy_name: decoy.name }),
    ...(keyId === undefined ? {} : { decoy_key_used: true as const, decoy_key_id: keyId }),
    ...(trapped ? { trapped: true as const } : {}),
  };
}
