/**
 * Proves the Judge's harness against the real thing: the real Judge checks, the real shop launcher
 * and the real demo shop as it is in this repository. The shop is probed first with the same
 * attack replay: while the password-guessing weak spot is open the Judge must report the attack
 * replay as failed (so it could never accept a fix that does nothing), and once a fix for it is
 * merged it must report it as passed. Either way the recorded student rush must pass, or the Judge
 * would reject every honest fix. So the test holds before and after a weak spot is fixed.
 */
import { cpSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanTempDirs, fixtureLines, signals, tempDir } from "../testing/support.js";
import { nodeExec } from "./exec.js";
import {
  cloneNodeModules,
  judge,
  replayAttack,
  replayRush,
  type CheckResult,
  type JudgeCheck,
} from "./judge.js";
import { Replayer } from "./replay.js";
import { builtShopLauncher } from "./shop-launcher.js";
import { WEAK_SPOTS } from "./weak-spots.js";

afterEach(cleanTempDirs);

const ROOT = join(import.meta.dirname, "..", "..", "..");
const SKIP = new Set(["node_modules", "dist", "coverage"]);
const CHECKOUT_ENTRIES = [
  "package.json",
  "tsconfig.base.json",
  ".prettierrc.json",
  ".prettierignore",
  "shared",
  "demo-shop",
];

/** A checkout with the demo shop and what it builds from (the shop's own code, unchanged). */
function shopCheckout(): string {
  const checkout = tempDir("nw-judge-real-");
  for (const entry of CHECKOUT_ENTRIES)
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

/**
 * What an attack replay against the real shop must look like: refused by its end when the weak
 * spot is fixed, otherwise reported as getting through.
 */
function expectWellFormedReplay(attack: CheckResult): void {
  if (attack.passed)
    expect(attack.summary).toMatch(
      /^\d+ attack requests: \d+ refused \(first at request \d+\), last status (403|413|423|429)$/,
    );
  else expect(attack.summary).toMatch(/^the attack still gets through: \d+ attack requests: \d+/);
}

describe("the Judge against the real demo shop", () => {
  it("reports the attack replay as the shop really answers it and passes the student rush", async () => {
    const checkout = shopCheckout();
    const launchShop = builtShopLauncher();
    const builds = [tsc("shared"), tsc("demo-shop")];
    const spot = WEAK_SPOTS.login_lockout;
    const incident = signals({ failed_logins: 40, login_attempts: 40, top_path: "/auth/login" });
    const rushLines = fixtureLines("student-rush");

    // Probe first: build the checkout's shop and replay the attack the Judge will replay. The
    // same shop must let the student rush through, and the other weak spots answer like a fixed
    // or an open weak spot does.
    expect(await cloneNodeModules(nodeExec, ROOT, checkout)).not.toBe("missing");
    for (const build of builds) {
      const built = await nodeExec(build.command, build.args, {
        cwd: checkout,
        env: { PATH: process.env.PATH ?? "" },
        timeoutMs: 120_000,
      });
      expect(built.exitCode, `${build.name}: ${built.stdout}${built.stderr}`).toBe(0);
    }
    let probe: CheckResult;
    const shop = await launchShop(checkout);
    try {
      const replayer = new Replayer(shop.url);
      probe = await replayAttack(replayer, spot, incident);
      expectWellFormedReplay(probe);
      const rush = await replayRush(replayer, rushLines);
      expect(rush.summary).toMatch(/0 failed that had succeeded, 0 refused/);
      expect(rush.passed).toBe(true);
      const flood = signals({ requests: 30, req_bytes: 30 * 4096 });
      for (const other of [WEAK_SPOTS.register_limit, WEAK_SPOTS.upload_quota])
        expectWellFormedReplay(await replayAttack(replayer, other, flood));
    } finally {
      await shop.close();
    }

    // The Judge on the same checkout must agree with the probe.
    const verdict = await judge(
      {
        exec: nodeExec,
        checks: builds,
        launchShop,
        checkTimeoutMs: 120_000,
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      },
      {
        repoDir: ROOT,
        checkout,
        spot,
        signals: incident,
        rush: rushLines,
        changedFiles: ["demo-shop/src/routes.ts"],
      },
    );
    const before = ["scope", "dependencies", "format", "build shared", "build demo-shop"];
    if (probe.passed) {
      // The weak spot is already fixed: the attack is refused and the rush passes.
      expect(verdict.results.map((r) => r.name)).toEqual([
        ...before,
        "attack replay",
        "student rush replay",
      ]);
      expect(verdict.results.every((r) => r.passed)).toBe(true);
      expect(verdict.passed).toBe(true);
    } else {
      // The weak spot is open: every check before the replay passes and the attack gets through.
      expect(verdict.results.map((r) => r.name)).toEqual([...before, "attack replay"]);
      expect(verdict.results.slice(0, -1).every((r) => r.passed)).toBe(true);
      expect(verdict.passed).toBe(false);
      expect(verdict.failure).toMatch(/^attack replay failed: the attack still gets through: \d+/);
    }
  }, 180_000);
});
