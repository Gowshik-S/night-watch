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
import { measureScaling } from "./timing.js";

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

  it("normalises 50,000 characters of adversarial path in linear time", () => {
    // Linear, not a fixed time limit: 4x the input may take up to 8x the time (a quadratic
    // regression takes 16x), so a slow shared CI runner can't fail it; 1 s is only a backstop.
    for (const unit of ["/", "/a", "a/", "//x"]) {
      const { ratio, scaledMs } = measureScaling(
        (size) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size),
        (path) => {
          normaliseDecoyPath(`${path}x`);
          normaliseDecoyPath(path);
        },
        50_000,
      );
      expect(ratio, unit).toBeLessThan(8);
      expect(scaledMs, unit).toBeLessThan(1_000);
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
