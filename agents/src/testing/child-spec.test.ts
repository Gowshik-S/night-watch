import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { containedPath, parseChildSpec } from "./child-spec.js";
import { cleanTempDirs, tempDir } from "./support.js";

afterEach(cleanTempDirs);

describe("contained paths", () => {
  it("accepts paths inside the root, existing or not, absolute or relative", () => {
    const root = tempDir();
    mkdirSync(join(root, "a"));
    writeFileSync(join(root, "a", "spec.json"), "{}");
    expect(containedPath(root, join(root, "a", "spec.json"))).toBe(join(root, "a", "spec.json"));
    expect(containedPath(root, join(root, "new", "db.sqlite"))).toBe(
      join(root, "new", "db.sqlite"),
    );
    expect(containedPath(root, "a/spec.json")).toBe(join(root, "a", "spec.json"));
    expect(containedPath(root, "./a/./x")).toBe(join(root, "a", "x"));
  });

  it("refuses empty paths, NUL bytes and any .. part", () => {
    const root = tempDir();
    expect(() => containedPath(root, "")).toThrow(/empty or invalid/);
    expect(() => containedPath(root, "a\0b")).toThrow(/empty or invalid/);
    expect(() => containedPath(root, "../escape")).toThrow(/must not contain/);
    expect(() => containedPath(root, `${root}/a/../b`)).toThrow(/must not contain/);
    expect(() => containedPath(root, "a\\..\\b")).toThrow(/must not contain/);
  });

  it("refuses the root itself and absolute paths outside it", () => {
    const root = tempDir();
    const other = tempDir();
    expect(() => containedPath(root, root)).toThrow(/is outside/);
    expect(() => containedPath(root, "/etc/passwd")).toThrow(/is outside/);
    expect(() => containedPath(root, join(other, "x"))).toThrow(/is outside/);
    expect(() => containedPath(root, `${root}-sibling/x`)).toThrow(/is outside/);
  });

  it("refuses a symlink inside the root that leads out of it", () => {
    const root = tempDir();
    const outside = tempDir();
    writeFileSync(join(outside, "secret"), "s");
    symlinkSync(outside, join(root, "link"));
    symlinkSync(join(outside, "secret"), join(root, "file-link"));
    expect(() => containedPath(root, join(root, "link", "secret"))).toThrow(/is outside/);
    expect(() => containedPath(root, join(root, "link", "new", "file"))).toThrow(/is outside/);
    expect(() => containedPath(root, join(root, "file-link"))).toThrow(/is outside/);
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "inner-link"));
    expect(containedPath(root, join(root, "inner-link", "x"))).toBe(join(root, "inner-link", "x"));
  });
});

describe("the fixer child's spec", () => {
  const spec = (root: string, overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      dbPath: join(root, "db", "night-watch.db"),
      journalPath: join(root, "journal.db"),
      fixture: {
        repo: join(root, "night-watch"),
        remote: join(root, "remote.git"),
        fixesDir: join(root, "fixes"),
        fakeTirion: join(root, "fake-tirion.mjs"),
        tirionLog: join(root, "tirion.log"),
      },
      slowMs: 30_000,
      ...overrides,
    });

  it("keeps a spec whose paths all stay inside the root", () => {
    const root = tempDir();
    const parsed = parseChildSpec(root, spec(root));
    expect(parsed.dbPath).toBe(join(root, "db", "night-watch.db"));
    expect(parsed.fixture.fakeTirion).toBe(join(root, "fake-tirion.mjs"));
    expect(parsed.slowMs).toBe(30_000);
  });

  it("refuses any path that leaves the root, and malformed specs", () => {
    const root = tempDir();
    expect(() => parseChildSpec(root, spec(root, { dbPath: "/etc/night-watch.db" }))).toThrow(
      /is outside/,
    );
    expect(() => parseChildSpec(root, spec(root, { journalPath: `${root}/../j.db` }))).toThrow(
      /must not contain/,
    );
    const fixture = { repo: "/", remote: "r", fixesDir: "f", fakeTirion: "t", tirionLog: "l" };
    expect(() => parseChildSpec(root, spec(root, { fixture }))).toThrow(/is outside/);
    expect(() => parseChildSpec(root, spec(root, { slowMs: -1 }))).toThrow();
    expect(() => parseChildSpec(root, spec(root, { dbPath: 3 }))).toThrow();
    expect(() => parseChildSpec(root, "not json")).toThrow();
  });
});
