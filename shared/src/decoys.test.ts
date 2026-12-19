import { describe, expect, it } from "vitest";
import {
  DECOY_KEY_PATTERN,
  DECOY_KEY_PREFIX,
  decoyFor,
  decoyKeyId,
  findDecoyKeys,
  isDecoyPath,
  matchesDecoyPrefix,
  newDecoyKey,
  normaliseDecoyPath,
} from "./decoys.js";

describe("decoy paths", () => {
  it("normalises case, repeated and trailing slashes, and drops the query", () => {
    expect(normaliseDecoyPath("/wp-admin/")).toBe("/wp-admin");
    expect(normaliseDecoyPath("//phpMyAdmin//")).toBe("/phpmyadmin");
    expect(normaliseDecoyPath("/.ENV?x=1#y")).toBe("/.env");
    expect(normaliseDecoyPath("/")).toBe("/");
    expect(normaliseDecoyPath("")).toBe("/");
    expect(normaliseDecoyPath("//")).toBe("/");
    expect(normaliseDecoyPath("/a///b////")).toBe("/a/b");
    expect(normaliseDecoyPath("/.git/?x=/")).toBe("/.git");
  });

  it("normalises 50,000 characters of adversarial path in under 50 ms", () => {
    for (const unit of ["/", "/a", "a/", "//x"]) {
      const path = unit.repeat(Math.ceil(50_000 / unit.length)).slice(0, 50_000);
      const started = performance.now();
      normaliseDecoyPath(`${path}x`);
      normaliseDecoyPath(path);
      expect(performance.now() - started, unit).toBeLessThan(50);
    }
  });

  it("matches variants and paths inside a decoy, but not look-alikes", () => {
    for (const path of ["/wp-admin/", "/.git/HEAD", "/phpMyAdmin/", "/.ENV", "/wp-admin/setup.php"])
      expect(decoyFor(path), path).toBeDefined();
    expect(decoyFor("/.git/HEAD")?.name).toBe("git-config");
    for (const path of ["/.github", "/wp-administrator", "/shops", "/.envy", "/"])
      expect(decoyFor(path), path).toBeUndefined();
    expect(matchesDecoyPrefix("/server-status/", "/server-status")).toBe(true);
    expect(isDecoyPath("/.AWS/credentials", new Set(["/.aws/credentials"]))).toBe(true);
    expect(isDecoyPath("/orders", ["/.env"])).toBe(false);
  });
});

describe("decoy key", () => {
  it("uses a neutral prefix that does not say decoy", () => {
    const key = newDecoyKey();
    expect(key.startsWith(DECOY_KEY_PREFIX)).toBe(true);
    expect(key.toLowerCase()).not.toContain("decoy");
    expect(key).toMatch(DECOY_KEY_PATTERN);
    expect(decoyKeyId(key)).toBe(key.slice(DECOY_KEY_PREFIX.length, DECOY_KEY_PREFIX.length + 12));
  });

  it("still recognises keys with the old prefix", () => {
    const old = `nwdecoy_${"ab".repeat(16)}`;
    expect(decoyKeyId(old)).toBe("ab".repeat(6));
    const fresh = newDecoyKey();
    expect(findDecoyKeys(`k=${old} and ${fresh}`)).toEqual([old, fresh]);
    expect(() => decoyKeyId("sk_live_0123")).toThrow();
  });
});
