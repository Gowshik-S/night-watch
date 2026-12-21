import { describe, expect, it } from "vitest";
import { AddressRanges, DEFAULT_SSH_ALLOWLIST, normaliseAddress, parseCidr } from "./cidr.js";
import {
  parseSshSegmentName,
  sortSshSegments,
  sshLogLineSchema,
  sshSegmentName,
} from "./schemas/ssh.js";
import {
  EXPECTED_VERDICT,
  SSH_DRILL_PATTERNS,
  isSshDrillPattern,
  trafficTruthLineSchema,
} from "./schemas/traffic-truth.js";
import { tokenMatches } from "./token.js";

describe("address ranges", () => {
  it("normalises addresses and refuses anything else", () => {
    expect(normaliseAddress("::ffff:198.51.100.7")).toBe("198.51.100.7");
    expect(normaliseAddress(" 2001:DB8::1 ")).toBe("2001:db8::1");
    expect(normaliseAddress("::ffff:zz")).toBeUndefined();
    expect(normaliseAddress("not-an-ip")).toBeUndefined();
    expect(normaliseAddress(undefined)).toBeUndefined();
  });

  it("parses CIDRs and bare addresses", () => {
    expect(parseCidr("100.64.0.0/10")).toEqual({
      network: "100.64.0.0",
      prefix: 10,
      family: "ipv4",
    });
    expect(parseCidr("2001:db8::1")).toEqual({
      network: "2001:db8::1",
      prefix: 128,
      family: "ipv6",
    });
    for (const bad of ["10.0.0.0/33", "10.0.0.0/", "10.0.0.0/8/1", "x/8", "::/129", "1.2.3.4/a"])
      expect(() => parseCidr(bad), bad).toThrow(/not a CIDR/);
  });

  it("checks the default SSH allowlist: Tailscale, loopback and private ranges", () => {
    const ranges = AddressRanges.sshAllowlist({});
    expect(ranges.ranges).toHaveLength(DEFAULT_SSH_ALLOWLIST.length);
    for (const inside of ["100.100.1.1", "127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1"])
      expect(ranges.has(inside), inside).toBe(true);
    for (const inside of ["::1", "fd12::1", "fe80::1", "::ffff:10.0.0.1"])
      expect(ranges.has(inside), inside).toBe(true);
    for (const outside of ["203.0.113.9", "100.128.0.1", "2001:db8::1", "nonsense", undefined])
      expect(ranges.has(outside), String(outside)).toBe(false);
    expect(AddressRanges.sshAllowlist({ NW_SSH_ALLOWLIST: " " }).ranges).toHaveLength(
      DEFAULT_SSH_ALLOWLIST.length,
    );
  });

  it("reads a custom list separated by commas or spaces", () => {
    const ranges = AddressRanges.sshAllowlist({ NW_SSH_ALLOWLIST: "10.0.0.0/8, 192.0.2.1  ::1" });
    expect(ranges.toString()).toBe("10.0.0.0/8,192.0.2.1/32,::1/128");
    expect(ranges.has("127.0.0.1")).toBe(false);
    expect(() => AddressRanges.parse("10.0.0.0/8,oops")).toThrow();
  });
});

describe("ssh-trap log", () => {
  it("names, parses and sorts segments", () => {
    const name = sshSegmentName("0123456789abcdef", 3);
    expect(name).toBe("ssh-0123456789abcdef-00000003.jsonl");
    expect(parseSshSegmentName(name)).toEqual({ name, bootId: "0123456789abcdef", n: 3 });
    expect(parseSshSegmentName("requests-0123456789abcdef-00000003.jsonl")).toBeUndefined();
    expect(() => sshSegmentName("XYZ", 0)).toThrow(/boot_id/);
    expect(() => sshSegmentName("0123456789abcdef", -1)).toThrow(/segment number/);
    const later = sshSegmentName("fedcba9876543210", 10);
    expect(sortSshSegments([later, "x.txt", name]).map((s) => s.n)).toEqual([3, 10]);
  });

  it("accepts each event and refuses raw passwords or unknown fields", () => {
    const base = {
      ts: "2026-12-22T01:00:00.000Z",
      boot_id: "0123456789abcdef",
      seq: 0,
      session: "s-abc",
      address: "203.0.113.9",
      port: 40000,
    };
    expect(sshLogLineSchema.parse({ ...base, event: "connect" }).event).toBe("connect");
    const attempt = {
      ...base,
      event: "auth_attempt",
      ident: "SSH-2.0-libssh",
      method: "password",
      username: "root",
      password_length: 6,
      password_hash: "0123456789ab",
      success: false,
    };
    expect(sshLogLineSchema.safeParse(attempt).success).toBe(true);
    expect(sshLogLineSchema.safeParse({ ...attempt, password: "123456" }).success).toBe(false);
    expect(sshLogLineSchema.safeParse({ ...attempt, password_hash: "123456" }).success).toBe(false);
    expect(
      sshLogLineSchema.safeParse({ ...base, event: "refused", reason: "blocked" }).success,
    ).toBe(true);
    expect(
      sshLogLineSchema.safeParse({
        ...base,
        event: "command",
        via: "shell",
        command: "x".repeat(201),
      }).success,
    ).toBe(false);
  });
});

describe("ssh drills in the truth file", () => {
  it("are attacks and valid truth patterns", () => {
    for (const pattern of SSH_DRILL_PATTERNS) {
      expect(isSshDrillPattern(pattern)).toBe(true);
      expect(EXPECTED_VERDICT[pattern]).toBe("attack");
    }
    expect(isSshDrillPattern("scanner")).toBe(false);
    const line = trafficTruthLineSchema.parse({
      event: "started",
      run_id: "run-1",
      wave_id: "run-1-0-ssh-intruder",
      pattern: "ssh-intruder",
      started_at: "2026-12-22T01:00:00.000Z",
      address: "127.0.0.1",
      expected_verdict: "attack",
    });
    expect(line.pattern).toBe("ssh-intruder");
  });
});

describe("tokenMatches", () => {
  it("accepts only the exact bearer token", () => {
    expect(tokenMatches("Bearer secret-token", "secret-token")).toBe(true);
    expect(tokenMatches("Bearer other", "secret-token")).toBe(false);
    expect(tokenMatches("secret-token", "secret-token")).toBe(false);
    expect(tokenMatches(undefined, "secret-token")).toBe(false);
    expect(tokenMatches("Bearer ", "")).toBe(false);
  });
});
