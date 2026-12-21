import { BlockList, isIP } from "node:net";

/**
 * Address ranges (CIDRs) for the SSH watch. `NW_SSH_ALLOWLIST` lists the addresses that are never
 * blocked, kicked or counted as attackers: by default the Tailscale range (the real sshd is only
 * reachable over Tailscale), loopback and the private ranges. Built on Node's `BlockList`, so no
 * address is ever matched with a regular expression.
 */
export const DEFAULT_SSH_ALLOWLIST: readonly string[] = [
  "100.64.0.0/10", // NOSONAR typescript:S1313 reserved range (Tailscale CGNAT), not a host
  "127.0.0.0/8", // NOSONAR typescript:S1313 reserved range (loopback), not a host
  "10.0.0.0/8", // NOSONAR typescript:S1313 reserved private range, not a host
  "172.16.0.0/12", // NOSONAR typescript:S1313 reserved private range, not a host
  "192.168.0.0/16", // NOSONAR typescript:S1313 reserved private range, not a host
  "::1/128", // NOSONAR typescript:S1313 reserved range (IPv6 loopback), not a host
  "fc00::/7", // NOSONAR typescript:S1313 reserved private range (IPv6 ULA), not a host
  "fe80::/10", // NOSONAR typescript:S1313 reserved range (IPv6 link-local), not a host
];

const MAPPED_PREFIX = "::ffff:";

/**
 * An address as Night Watch records it: an IPv4-mapped IPv6 address (`::ffff:198.51.100.7`, how a
 * dual-stack socket reports an IPv4 client) becomes the plain IPv4 address, IPv6 is lowercased.
 * Returns undefined for anything that is not an IP address.
 */
export function normaliseAddress(address: string | undefined): string | undefined {
  if (address === undefined) return undefined;
  const lower = address.trim().toLowerCase();
  if (lower.startsWith(MAPPED_PREFIX) && isIP(lower.slice(MAPPED_PREFIX.length)) === 4)
    return lower.slice(MAPPED_PREFIX.length);
  return isIP(lower) === 0 ? undefined : lower;
}

export interface Cidr {
  readonly network: string;
  readonly prefix: number;
  readonly family: "ipv4" | "ipv6";
}

/** Parses `a.b.c.d/n` or `x:y::/n` (a bare address is a /32 or /128). Throws on anything else. */
export function parseCidr(text: string): Cidr {
  const [rawNetwork = "", rawPrefix, extra] = text.trim().split("/");
  const network = normaliseAddress(rawNetwork);
  if (network === undefined || extra !== undefined) throw new Error(`not a CIDR: "${text}"`);
  const family = isIP(network) === 4 ? "ipv4" : "ipv6";
  const max = family === "ipv4" ? 32 : 128;
  const prefix = rawPrefix === undefined ? max : Number(rawPrefix);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max || rawPrefix?.trim() === "")
    throw new Error(`not a CIDR: "${text}"`);
  return { network, prefix, family };
}

/** A set of ranges an address can be checked against. */
export class AddressRanges {
  private readonly list = new BlockList();

  constructor(readonly ranges: readonly Cidr[]) {
    for (const range of ranges) this.list.addSubnet(range.network, range.prefix, range.family);
  }

  /** Parses a comma- or whitespace-separated list such as `NW_SSH_ALLOWLIST`. Throws on a bad entry. */
  static parse(text: string): AddressRanges {
    const entries = text
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "");
    return new AddressRanges(entries.map(parseCidr));
  }

  /** The default SSH allowlist, or the one from `NW_SSH_ALLOWLIST` when it is set and not empty. */
  static sshAllowlist(env: NodeJS.ProcessEnv): AddressRanges {
    const raw = env.NW_SSH_ALLOWLIST?.trim() ?? "";
    return AddressRanges.parse(raw === "" ? DEFAULT_SSH_ALLOWLIST.join(",") : raw);
  }

  /** Whether the address is inside one of the ranges. Anything that is not an address is not. */
  has(address: string | undefined): boolean {
    const normal = normaliseAddress(address);
    if (normal === undefined) return false;
    return this.list.check(normal, isIP(normal) === 4 ? "ipv4" : "ipv6");
  }

  toString(): string {
    return this.ranges.map((r) => `${r.network}/${String(r.prefix)}`).join(",");
  }
}
