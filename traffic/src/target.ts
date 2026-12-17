import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { FetchLike } from "./runner.js";

export interface ResolvedAddress {
  readonly address: string;
  readonly family: number;
}

/** Resolves a host name to every address it has (like `dns.lookup(host, { all: true })`). */
export type LookupAll = (host: string) => Promise<readonly ResolvedAddress[]>;

export const systemLookup: LookupAll = (host) => dnsLookup(host, { all: true, verbatim: true });

/** The Docker Compose service name of the demo shop: the one non-loopback target allowed. */
export const DOCKER_SERVICE = "demo-shop";

/** A target and the one address every request of the run connects to. */
export interface PinnedTarget {
  readonly url: URL;
  readonly address: string;
  readonly family: 4 | 6;
}

export type ResolveResult =
  | { readonly kind: "ok"; readonly target: PinnedTarget }
  | { readonly kind: "error"; readonly message: string };

/** Loopback only: 127.0.0.0/8 or exactly ::1 (not 0.0.0.0, ::, or IPv4-mapped forms). */
export function isLoopbackAddress(address: string): boolean {
  if (isIP(address) === 4) return address.split(".")[0] === "127";
  return address === "::1";
}

/** The URL's host without IPv6 brackets. */
export function bareHost(url: URL): string {
  const host = url.hostname.toLowerCase();
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * Checks the target before any traffic is sent. Every address the host resolves to must be
 * loopback, except for the exact Docker service name `demo-shop` or with `allowRemote`. Names are
 * never trusted: `localhost`, `*.localhost`, single-label names and wildcard DNS such as nip.io are
 * all resolved and checked. The address returned is then pinned for the whole run, so a later DNS
 * answer (DNS rebinding) can't move the traffic somewhere else.
 */
export async function resolveTarget(
  url: URL,
  allowRemote: boolean,
  lookup: LookupAll = systemLookup,
): Promise<ResolveResult> {
  const host = bareHost(url);
  let addresses: readonly ResolvedAddress[];
  const literal = isIP(host);
  if (literal === 0) {
    try {
      addresses = await lookup(host);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      return { kind: "error", message: `cannot resolve ${host}${code === "" ? "" : ` (${code})`}` };
    }
  } else {
    addresses = [{ address: host, family: literal }];
  }
  const first = addresses[0];
  if (first === undefined) return { kind: "error", message: `${host} has no addresses` };
  const trusted = allowRemote || host === DOCKER_SERVICE;
  const outside = addresses.filter((a) => !isLoopbackAddress(a.address)).map((a) => a.address);
  if (!trusted && outside.length > 0) {
    return {
      kind: "error",
      message: `refusing target ${host}: it resolves to ${outside.join(", ")}, which is not loopback (pass --allow-remote to override)`,
    };
  }
  return {
    kind: "ok",
    target: { url, address: first.address, family: first.family === 6 ? 6 : 4 },
  };
}

/** A `lookup` for sockets that always answers with the pinned address. */
export function pinnedLookup(pin: Pick<PinnedTarget, "address" | "family">): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) callback(null, [{ address: pin.address, family: pin.family }]);
    else callback(null, pin.address, pin.family);
  };
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function responseHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

export interface PinnedFetch {
  readonly fetch: FetchLike;
  /** Closes the kept-alive connections. */
  close(): void;
}

/**
 * A fetch that connects only to the pinned address, whatever the URL's host name resolves to
 * later. The Host header and TLS server name still come from the URL. Connections are kept alive
 * and capped at `maxSockets`.
 */
export function createPinnedFetch(
  pin: Pick<PinnedTarget, "address" | "family">,
  maxSockets = 10,
): PinnedFetch {
  const lookup = pinnedLookup(pin);
  const agents = {
    http: new http.Agent({ keepAlive: true, maxSockets }),
    https: new https.Agent({ keepAlive: true, maxSockets }),
  };
  const fetch: FetchLike = (url, init) =>
    new Promise<Response>((resolveResponse, reject) => {
      const secure = url.protocol === "https:";
      const request = (secure ? https : http).request(
        url,
        {
          method: init.method ?? "GET",
          headers: init.headers as Record<string, string> | undefined,
          agent: secure ? agents.https : agents.http,
          lookup,
          ...(init.signal === null || init.signal === undefined ? {} : { signal: init.signal }),
        },
        (response) => {
          const chunks: Buffer[] = [];
          let ended = false;
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            ended = true;
            const status = response.statusCode ?? 0;
            const body = NULL_BODY_STATUSES.has(status)
              ? null
              : new Uint8Array(Buffer.concat(chunks));
            resolveResponse(
              new Response(body, { status, headers: responseHeaders(response.headers) }),
            );
          });
          response.on("error", reject);
          response.on("close", () => {
            if (!ended) reject(new Error("connection closed before the response ended"));
          });
        },
      );
      request.on("error", reject);
      request.end(init.body as string | Buffer | undefined);
    });
  return {
    fetch,
    close: () => {
      agents.http.destroy();
      agents.https.destroy();
    },
  };
}
