import { readFileSync } from "node:fs";
import { AddressRanges, normaliseAddress } from "@night-watch/shared";

/**
 * Public mode's check that internet clients reach the decoy with their own address. Docker's
 * default iptables port publishing keeps the client's address; its userland proxy (used for IPv6,
 * hairpin and loopback connections, or when iptables is off) hands the container its network's
 * gateway address instead. The gateway is a private address, and private addresses are on the
 * server's allowlist, so every attacker coming in that way would be silently ignored. This module
 * notices connections from private addresses and says so, at most once per address per hour.
 */

/** Addresses no internet client has: loopback, the private ranges, link-local and unique-local. */
export const NON_PUBLIC_RANGES = AddressRanges.parse(
  "127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,::1/128,fc00::/7,fe80::/10",
);

/** One warning per address in this time. */
export const ADDRESS_WARNING_INTERVAL_MS = 60 * 60 * 1000;
/** Addresses remembered for the interval; past this the memory starts again (bounded). */
const MAX_REMEMBERED = 10_000;

/**
 * The default route's gateway from Linux's `/proc/net/route` text (the gateway field is
 * little-endian hex): inside a container, the Docker network's gateway. Pure.
 */
export function defaultGateway(routeTable: string): string | undefined {
  for (const line of routeTable.split("\n").slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (destination !== "00000000" || gateway === undefined || !/^[0-9A-Fa-f]{8}$/.test(gateway))
      continue;
    const bytes = [6, 4, 2, 0].map((at) => Number.parseInt(gateway.slice(at, at + 2), 16));
    if (bytes.every((b) => b === 0)) continue;
    return bytes.join(".");
  }
  return undefined;
}

/** The container's gateway, or undefined where there is no `/proc/net/route` (not Linux). */
export function readDefaultGateway(path = "/proc/net/route"): string | undefined {
  try {
    return defaultGateway(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** What public mode prints at start-up, or undefined outside public mode. Pure. */
export function startupNotice(
  publicMode: boolean,
  gateway: string | undefined,
): string | undefined {
  if (!publicMode) return undefined;
  const where = gateway === undefined ? "" : ` (Docker's gateway here is ${gateway})`;
  return (
    "ssh-trap: public mode: internet clients must arrive with their own address. Connections " +
    `from private or Docker gateway addresses${where} are on the allowlist and never counted; ` +
    "each one gets a WARNING here and in the night-shift log."
  );
}

/** The warning for one address. Pure. */
export function warningText(address: string, gateway: boolean): string {
  const what = gateway
    ? `from ${address}, Docker's gateway, instead of the client's own address`
    : `from the private address ${address}`;
  return (
    `ssh-trap: WARNING: public mode, but a connection came ${what}. The allowlist ignores it, so ` +
    "if internet connections arrive this way every attacker goes unseen. Expected only for drills " +
    "run on this server or hosts on the private network; otherwise make Docker keep client " +
    "addresses (iptables port publishing, IPv4)."
  );
}

export interface AddressWarning {
  readonly address: string;
  readonly gateway: boolean;
}

export interface AddressWatchOptions {
  readonly publicMode: boolean;
  /** The container's Docker gateway, if known. */
  readonly gateway: string | undefined;
  readonly now?: () => number;
}

/** Decides which connections get a warning: public mode, a private address, once per hour each. */
export class AddressWatch {
  private readonly last = new Map<string, number>();
  private readonly gateway: string | undefined;
  private readonly now: () => number;

  constructor(private readonly options: AddressWatchOptions) {
    this.gateway = normaliseAddress(options.gateway);
    this.now = options.now ?? Date.now;
  }

  /** The warning a connection from `address` should raise now, if any. */
  check(address: string): AddressWarning | undefined {
    if (!this.options.publicMode) return undefined;
    const gateway = this.gateway !== undefined && address === this.gateway;
    if (!gateway && !NON_PUBLIC_RANGES.has(address)) return undefined;
    const nowMs = this.now();
    const last = this.last.get(address);
    if (last !== undefined && nowMs - last < ADDRESS_WARNING_INTERVAL_MS) return undefined;
    if (this.last.size >= MAX_REMEMBERED) this.last.clear();
    this.last.set(address, nowMs);
    return { address, gateway };
  }
}
