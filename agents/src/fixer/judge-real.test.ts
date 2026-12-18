/**
 * Proves the Judge's harness against the real thing: the real Judge checks, the real shop launcher
 * and the real, unfixed demo shop. The attack replay must NOT be refused (the weak spot is there)
 * and the recorded student rush must pass; otherwise the Judge could accept a fix that does nothing
 * or reject every honest fix.
 */
import { cpSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanTempDirs, fixtureLines, signals, tempDir } from "../testing/support.js";
import { nodeExec } from "./exec.js";
import { judge, replayAttack, replayRush, type JudgeCheck } from "./judge.js";
import { Replayer } from "./replay.js";
import { builtShopLauncher } from "./shop-launcher.js";
import { WEAK_SPOTS } from "./weak-spots.js";

afterEach(cleanTempDirs);

const ROOT = join(import.meta.dirname, "..", "..", "..");
const SKIP = new Set(["node_modules", "dist", "coverage"]);

/** A checkout with the demo shop and what it builds from (the shop's own code, unchanged). */
function shopCheckout(): string {
  const checkout = tempDir("nw-judge-real-");
  for (const entry of ["package.json", "tsconfig.base.json", "shared", "demo-shop"])
    cpSync(join(ROOT, entry), join(checkout, entry), {
      recursive: true,
      filter: (source) => !SKIP.has(source.split("/").at(-1) ?? ""),
    });
  return checkout;
}

const tsc = (project: string): JudgeCheck => ({
  name: `build ${project}`,
  command: process.execPath,
  args: [
    join("node_modules", "typescript", "bin", "tsc"),
    "-p",
    join(project, "tsconfig.build.json"),
  ],
});

describe("the Judge against the real, unfixed demo shop", () => {
  it("lets the attack through (so it is not refused) and passes the student rush", async () => {
    const checkout = shopCheckout();
    const launchShop = builtShopLauncher();
    const deps = {
      exec: nodeExec,
      checks: [tsc("shared"), tsc("demo-shop")],
      launchShop,
      checkTimeoutMs: 120_000,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    };
    const incident = signals({ failed_logins: 40, login_attempts: 40, top_path: "/auth/login" });
    const verdict = await judge(deps, {
      repoDir: ROOT,
      checkout,
      spot: WEAK_SPOTS.login_lockout,
      signals: incident,
      rush: fixtureLines("student-rush"),
      changedFiles: ["demo-shop/src/routes.ts"],
    });
    expect(verdict.results.slice(0, -1).every((r) => r.passed)).toBe(true);
    expect(verdict.results.map((r) => r.name)).toEqual([
      "scope",
      "dependencies",
      "build shared",
      "build demo-shop",
      "attack replay",
    ]);
    expect(verdict.passed).toBe(false);
    expect(verdict.failure).toMatch(
      /the attack still gets through: \d+ attack requests: 0 refused/,
    );

    // The same real shop: the rush gets through, and the other two weak spots are open as well.
    const shop = await launchShop(checkout);
    try {
      const replayer = new Replayer(shop.url);
      const rush = await replayRush(replayer, fixtureLines("student-rush"));
      expect(rush.summary).toMatch(/0 failed that had succeeded, 0 refused/);
      expect(rush.passed).toBe(true);
      const flood = signals({ requests: 30, req_bytes: 30 * 4096 });
      for (const spot of [WEAK_SPOTS.register_limit, WEAK_SPOTS.upload_quota]) {
        const attack = await replayAttack(replayer, spot, flood);
        expect(attack.summary).toMatch(/0 refused/);
        expect(attack.passed).toBe(false);
      }
    } finally {
      await shop.close();
    }
  }, 180_000);
});
