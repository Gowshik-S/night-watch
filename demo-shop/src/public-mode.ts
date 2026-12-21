import { createHmac } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { UserAgentClass } from "@night-watch/shared";

type HeaderValue = string | string[] | undefined;
type Family = "ipv4" | "ipv6";

/** Most `X-Forwarded-For` hops looked at; a longer header is cut from the left. */
export const MAX_FORWARDED_HOPS = 20;
export const DEFAULT_TRUSTED_PROXIES = "127.0.0.1,::1";

/** The address in its plain form (IPv4-mapped IPv6 becomes IPv4), or undefined when it isn't one. */
export function normaliseIp(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const ip = value.trim().toLowerCase();
  const mapped = ip.startsWith("::ffff:") ? ip.slice(7) : undefined;
  if (mapped !== undefined && isIP(mapped) === 4) return mapped;
  return isIP(ip) === 0 ? undefined : ip;
}

function familyOf(ip: string): Family {
  return isIP(ip) === 6 ? "ipv6" : "ipv4";
}

/**
 * Parses a comma-separated list of addresses and CIDR ranges (`127.0.0.1,172.30.80.10/32`).
 * Throws on any entry that isn't one.
 */
export function parseAddressList(list: string): BlockList {
  const blocks = new BlockList();
  for (const entry of list
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const [address = "", prefixText] = entry.split("/");
    const ip = normaliseIp(address);
    if (ip === undefined) throw new Error(`not an IP address: ${entry}`);
    const family = familyOf(ip);
    if (prefixText === undefined) {
      blocks.addAddress(ip, family);
      continue;
    }
    const prefix = Number(prefixText);
    const max = family === "ipv4" ? 32 : 128;
    if (!/^\d{1,3}$/.test(prefixText) || prefix > max) throw new Error(`bad prefix: ${entry}`);
    blocks.addSubnet(ip, prefix, family);
  }
  return blocks;
}

const LOOPBACK = parseAddressList("127.0.0.0/8,::1/128");
/** Loopback and private ranges: this machine, the Docker networks and the server's LAN. */
const PRIVATE = parseAddressList(
  "127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,::1/128,fc00::/7",
);

function inList(list: BlockList, ip: string): boolean {
  return list.check(ip, familyOf(ip));
}

export function isLoopbackIp(ip: string): boolean {
  return inList(LOOPBACK, ip);
}

export function isPrivateIp(ip: string): boolean {
  return inList(PRIVATE, ip);
}

/** Every hop in the `X-Forwarded-For` header(s), left to right. Pure. */
export function forwardedHops(header: HeaderValue): string[] {
  const values = Array.isArray(header) ? header : [header ?? ""];
  return values
    .flatMap((value) => value.split(","))
    .map((hop) => hop.trim())
    .filter(Boolean)
    .slice(-MAX_FORWARDED_HOPS);
}

/**
 * The client's address. `X-Forwarded-For` is read only when the connection comes from a trusted
 * proxy, and then the rightmost hop that isn't a trusted proxy is the client (hops to its left were
 * written by the client and prove nothing). An unreadable hop stops the walk at the last trusted
 * one. Without a trusted proxy, the socket address is the client. Pure.
 */
export function clientAddress(
  socketIp: string | undefined,
  forwardedFor: HeaderValue,
  trusted: BlockList,
): string | undefined {
  const peer = normaliseIp(socketIp);
  if (peer === undefined || !inList(trusted, peer)) return peer;
  let client = peer;
  for (const hop of forwardedHops(forwardedFor).reverse()) {
    const ip = normaliseIp(hop);
    if (ip === undefined) break;
    client = ip;
    if (!inList(trusted, ip)) break;
  }
  return client;
}

export interface ClientIdentity {
  readonly visitorId: string;
  readonly address: string;
}

/**
 * Public mode: the shop trusts no client header from the internet. Only a trusted proxy (Caddy on
 * its fixed compose address, or loopback) may set `X-Forwarded-For`. Visitors from the internet
 * get a pseudonymous address (`ip-...`) and visitor ID (`pv-...`, from the address and user agent
 * class), keyed with a secret salt so real addresses never reach the logs, the agents or reports.
 * Only drills from this machine or a private network (the traffic generator against 127.0.0.1) keep
 * their `X-Visitor-Id` and `X-Address-Group` headers.
 */
export class PublicMode {
  constructor(
    private readonly trusted: BlockList,
    private readonly salt: string,
  ) {}

  static from(trustedProxies: string, salt: string): PublicMode {
    return new PublicMode(parseAddressList(trustedProxies), salt);
  }

  /** True when this client may set the drill headers: private, and not the proxy itself. */
  isDrillClient(client: string | undefined): boolean {
    if (client === undefined || !isPrivateIp(client)) return false;
    return isLoopbackIp(client) || !inList(this.trusted, client);
  }

  /**
   * The derived identity for a request, or undefined when it is a drill whose headers may be used.
   */
  identify(
    socketIp: string | undefined,
    forwardedFor: HeaderValue,
    userAgentClass: UserAgentClass,
  ): ClientIdentity | undefined {
    const client = clientAddress(socketIp, forwardedFor, this.trusted);
    if (this.isDrillClient(client)) return undefined;
    const address = client ?? "unknown";
    return {
      address: `ip-${this.tag(`address|${address}`)}`,
      visitorId: `pv-${this.tag(`visitor|${address}|${userAgentClass}`)}`,
    };
  }

  private tag(text: string): string {
    return createHmac("sha256", this.salt).update(text).digest("hex").slice(0, 16);
  }
}
