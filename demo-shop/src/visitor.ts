import { IDENTIFIER_PATTERN, type UserAgentClass } from "@night-watch/shared";

/** Prefix of the visitor ID given to a connection that sent no `X-Visitor-Id` header. */
export const ANONYMOUS_PREFIX = "anon";
/** Prefix of the visitor ID given to a connection whose `X-Visitor-Id` is malformed. */
export const INVALID_PREFIX = "invalid";
export const DIRECT_ADDRESS = "direct";
export const INVALID_ADDRESS = "invalid";

type HeaderValue = string | string[] | undefined;

function single(value: HeaderValue): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Gives every connection its own short ID (`<boot prefix>-<n>`), so requests without a usable
 * visitor header are told apart per connection instead of sharing one ID that a single limit
 * would hit for everyone.
 */
export class ConnectionIds {
  private readonly ids = new WeakMap<object, string>();
  private next = 0;
  private readonly prefix: string;

  constructor(bootId: string) {
    this.prefix = bootId.slice(0, 8);
  }

  idFor(connection: object): string {
    let id = this.ids.get(connection);
    if (id === undefined) {
      this.next += 1;
      id = `${this.prefix}-${this.next.toString(36)}`;
      this.ids.set(connection, id);
    }
    return id;
  }
}

/**
 * Reads the visitor ID from `X-Visitor-Id`; without a usable one, the connection's own ID is used
 * (`anon-...` when missing, `invalid-...` when malformed). DEMO ONLY: a real app must never trust a
 * header the client sets, because anyone can send any value.
 */
export function visitorIdFrom(header: HeaderValue, connectionId: string): string {
  const raw = single(header)?.trim();
  if (raw === undefined || raw === "") return `${ANONYMOUS_PREFIX}-${connectionId}`;
  return IDENTIFIER_PATTERN.test(raw) ? raw : `${INVALID_PREFIX}-${connectionId}`;
}

/** Reads the shared address group from `X-Address-Group` (demo only, like the visitor ID). */
export function addressFrom(header: HeaderValue): string {
  const raw = single(header)?.trim();
  if (raw === undefined || raw === "") return DIRECT_ADDRESS;
  return IDENTIFIER_PATTERN.test(raw) ? raw : INVALID_ADDRESS;
}

/** True for a connection from this machine (the Docker healthcheck runs inside the container). */
export function isLoopback(ip: string | undefined): boolean {
  if (ip === undefined) return false;
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  return ip === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

const SCRIPT_AGENT =
  /curl|wget|python|go-http|java\/|okhttp|node|undici|axios|libwww|httpclient|scan|bot|spider|crawl/i;
const BROWSER_AGENT = /^Mozilla\/5\.0 \(.+\) .*(Gecko|AppleWebKit|Chrome|Safari|Firefox)/;

/** Rough guess at what sent the request, from its User-Agent. */
export function classifyUserAgent(header: HeaderValue): UserAgentClass {
  const agent = single(header)?.trim() ?? "";
  if (agent === "") return "unknown";
  if (SCRIPT_AGENT.test(agent)) return "script";
  return BROWSER_AGENT.test(agent) ? "browser" : "unknown";
}
