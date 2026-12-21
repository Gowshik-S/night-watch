import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADDRESS_WARNING_INTERVAL_MS,
  AddressWatch,
  defaultGateway,
  readDefaultGateway,
  startupNotice,
  warningText,
} from "./address-watch.js";
import { readSshTrapConfig } from "./config.js";

const ROUTES = [
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
  "eth1\t0000FEA9\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0",
  "eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
].join("\n");

describe("the Docker gateway", () => {
  it("reads the default route's gateway from /proc/net/route", () => {
    expect(defaultGateway(ROUTES)).toBe("172.18.0.1");
  });

  it("finds none without a default route, with a zero gateway or bad text", () => {
    expect(defaultGateway(ROUTES.split("\n").slice(0, 2).join("\n"))).toBeUndefined();
    expect(defaultGateway("Iface\tDestination\tGateway\neth0\t00000000\t00000000")).toBeUndefined();
    expect(defaultGateway("Iface\tDestination\tGateway\neth0\t00000000\tnothex!!")).toBeUndefined();
    expect(defaultGateway("")).toBeUndefined();
  });

  it("is undefined where the route table can't be read", () => {
    expect(readDefaultGateway(join(import.meta.dirname, "no-such-route-file"))).toBeUndefined();
  });
});

describe("public mode's address warnings", () => {
  it("is off by default and on with NW_PUBLIC_MODE=true", () => {
    expect(readSshTrapConfig({}).publicMode).toBe(false);
    expect(readSshTrapConfig({ NW_PUBLIC_MODE: "true" }).publicMode).toBe(true);
    expect(() => readSshTrapConfig({ NW_PUBLIC_MODE: "yes" })).toThrow();
  });

  it("warns about private and gateway addresses once per hour each, never about public ones", () => {
    let now = 0;
    const watch = new AddressWatch({ publicMode: true, gateway: "172.18.0.1", now: () => now });
    expect(watch.check("203.0.113.7")).toBeUndefined();
    expect(watch.check("100.64.1.2")).toBeUndefined();
    expect(watch.check("172.18.0.1")).toEqual({ address: "172.18.0.1", gateway: true });
    expect(watch.check("172.18.0.1")).toBeUndefined();
    expect(watch.check("10.1.2.3")).toEqual({ address: "10.1.2.3", gateway: false });
    expect(watch.check("fe80::1")).toEqual({ address: "fe80::1", gateway: false });
    now = ADDRESS_WARNING_INTERVAL_MS;
    expect(watch.check("172.18.0.1")).toEqual({ address: "172.18.0.1", gateway: true });
  });

  it("stays quiet outside public mode, and works without a known gateway", () => {
    const off = new AddressWatch({ publicMode: false, gateway: "172.18.0.1" });
    expect(off.check("172.18.0.1")).toBeUndefined();
    const unknown = new AddressWatch({ publicMode: true, gateway: undefined });
    expect(unknown.check("172.18.0.1")).toEqual({ address: "172.18.0.1", gateway: false });
  });

  it("says what is wrong and what to do", () => {
    expect(startupNotice(false, "172.18.0.1")).toBeUndefined();
    expect(startupNotice(true, "172.18.0.1")).toContain("Docker's gateway here is 172.18.0.1");
    expect(startupNotice(true, undefined)).not.toContain("gateway here");
    expect(warningText("172.18.0.1", true)).toMatch(/WARNING.*Docker's gateway.*goes unseen/);
    expect(warningText("10.0.0.5", false)).toContain("the private address 10.0.0.5");
  });
});
