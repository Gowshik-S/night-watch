import { IDENTIFIER_PATTERN, type UserAgentClass } from "@night-watch/shared";

/** Visitor ID used when the request has no `X-Visitor-Id` header. */
export const ANONYMOUS_VISITOR = "anonymous";
/** Visitor ID used when `X-Visitor-Id` is present but malformed. */
export const INVALID_VISITOR = "invalid";
export const DIRECT_ADDRESS = "direct";

type HeaderValue = string | string[] | undefined;

function single(value: HeaderValue): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function identifierOr(value: HeaderValue, missing: string): string {
  const raw = single(value)?.trim();
  if (raw === undefined || raw === "") return missing;
  return IDENTIFIER_PATTERN.test(raw) ? raw : INVALID_VISITOR;
}

/**
 * Reads the visitor ID from `X-Visitor-Id`. DEMO ONLY: a real app must never trust a header the
 * client sets, because anyone can send any value.
 */
export function visitorIdFrom(header: HeaderValue): string {
  return identifierOr(header, ANONYMOUS_VISITOR);
}

/** Reads the shared address group from `X-Address-Group` (demo only, like the visitor ID). */
export function addressFrom(header: HeaderValue): string {
  return identifierOr(header, DIRECT_ADDRESS);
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
