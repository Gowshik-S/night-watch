/** Fakes for the Fixer and Judge tests: a fake `tirion`, a fake `gh`, a git repo and a fake shop. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import type { OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import type { Analysis } from "@night-watch/shared";
import { fixedPath, requireBinary } from "../fixer/binaries.js";
import type { FixerConfig } from "../fixer/config.js";
import { nodeExec, recordingExec, type Exec, type ExecRecord } from "../fixer/exec.js";
import type { FixerDeps } from "../fixer/fixer.js";
import { Git } from "../fixer/git.js";
import { GitHub } from "../fixer/github.js";
import type { ShopLauncher } from "../fixer/shop-launcher.js";
import type { Db } from "../db/database.js";
import { DEFAULT_LEASE_TTL_MS, type LeaseOptions } from "../db/leases.js";
import { Advisors } from "../models/advisors.js";
import { ModelBudget } from "../models/budget.js";
import { Responder } from "../responder/responder.js";
import { createIncidentRunner } from "../workflow/runner.js";
import {
  fixtureLines,
  scriptedAgents,
  seedIncident,
  signals,
  tempDir,
  testThresholds,
} from "./support.js";

/** The file the fake Tirion writes; its `MODE=` line tells the fake shop how to behave. */
export const FIX_FILE = join("demo-shop", "src", "login-lockout.ts");

/**
 * A fake `tirion`: `vortex status` answers from TIRION_FAKE_VORTEX; a `--prompt @file` run behaves
 * as TIRION_FAKE_MODE says (good, block-all, bad-then-good, ask, hang, slow, fail, tamper-config)
 * and prints result JSON. Each run appends `start` and `end` lines (with its pid) to
 * `<TIRION_FAKE_LOG>.events`, and a `concurrent` line when another fake run is still alive.
 */
const FAKE_TIRION = String.raw`
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
const log = process.env.TIRION_FAKE_LOG;
if (log) appendFileSync(log, JSON.stringify({ args, cwd: process.cwd(), env: Object.keys(process.env).sort() }) + "\n");
if (args[0] === "vortex") {
  const ready = process.env.TIRION_FAKE_VORTEX === "ready";
  console.log(ready ? "Vortex is ready" : "Vortex is not set up");
  process.exit(ready ? 0 : 1);
}
const events = log ? log + ".events" : undefined;
const marker = log ? log + ".running" : undefined;
const event = (e) => {
  if (events) appendFileSync(events, JSON.stringify({ ...e, pid: process.pid, t: Date.now() }) + "\n");
};
if (marker && existsSync(marker)) {
  const other = Number(readFileSync(marker, "utf8"));
  let alive = false;
  try { process.kill(other, 0); alive = true; } catch (error) { alive = error.code === "EPERM"; }
  if (alive && other !== process.pid) event({ event: "concurrent", other });
}
if (marker) writeFileSync(marker, String(process.pid));
event({ event: "start" });
const taskFile = args[args.indexOf("--prompt") + 1].slice(1);
const task = readFileSync(taskFile, "utf8");
const session = args[args.indexOf("--session-id") + 1];
const retry = task.includes("previous attempt was rejected");
let mode = process.env.TIRION_FAKE_MODE ?? "good";
if (mode === "bad-then-good") mode = retry ? "good" : "block-all";
const result = (status, classification, code) => {
  console.log(JSON.stringify({ schema_version: 1, session_id: session, outcome: { status, reason: classification },
    exit_code: code, exit_classification: classification, cost: { total_usd: 0.25 } }));
  event({ event: "end" });
  if (marker) rmSync(marker, { force: true });
  process.exit(code);
};
const writeFix = () => {
  mkdirSync("demo-shop/src", { recursive: true });
  const shopMode = mode === "good" || mode === "slow" || mode === "tamper-config" ? "lockout" : mode;
  writeFileSync("demo-shop/src/login-lockout.ts", "// MODE=" + shopMode + "\nexport const LOCKOUT = 5;\n");
};
if (mode === "ask") result("failed", "permission_fail", 1);
if (mode === "fail") result("failed", "provider_error", 1);
if (mode === "hang") setTimeout(() => result("completed", "success", 0), 600000);
else if (mode === "slow")
  setTimeout(() => { writeFix(); result("completed", "success", 0); }, Number(process.env.TIRION_FAKE_SLOW_MS ?? "4000"));
else {
  writeFix();
  if (mode === "tamper-config") execFileSync("git", ["config", "core.sshCommand", "echo tampered"]);
  result("completed", "success", 0);
}
`;

/** One line of the fake Tirion's `.events` file. */
export interface TirionEvent {
  readonly event: "start" | "end" | "concurrent";
  readonly pid: number;
  readonly t: number;
}

export function tirionEvents(fixture: GitFixture): TirionEvent[] {
  const path = `${fixture.tirionLog}.events`;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as TirionEvent);
}

export interface GitFixture {
  readonly repo: string;
  readonly remote: string;
  readonly fixesDir: string;
  readonly fakeTirion: string;
  readonly tirionLog: string;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await nodeExec(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
    { cwd },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A repository on `main` with a demo shop file, a bare remote, and the fake Tirion script. */
export async function gitFixture(): Promise<GitFixture> {
  const root = tempDir("nw-fixer-");
  const repo = join(root, "night-watch");
  const remote = join(root, "remote.git");
  mkdirSync(join(repo, "demo-shop", "src"), { recursive: true });
  mkdirSync(join(repo, "node_modules", "fake-dep"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repo, "demo-shop", "src", "routes.ts"), "export const routes = 1;\n");
  await git(root, "init", "--bare", "-b", "main", remote);
  await git(repo, "init", "-b", "main");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "Initial commit");
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "origin", "main");
  const fakeTirion = join(root, "fake-tirion.mjs");
  writeFileSync(fakeTirion, FAKE_TIRION);
  return {
    repo,
    remote,
    fixesDir: join(root, "fixes"),
    fakeTirion,
    tirionLog: join(root, "tirion.log"),
  };
}

export function remoteBranches(fixture: GitFixture): Promise<string> {
  return git(fixture.remote, "branch", "--list");
}

export function commitsOn(fixture: GitFixture, branch: string): Promise<string> {
  return git(fixture.repo, "log", "--format=%s", `main..${branch}`);
}

export interface FakePr {
  number: number;
  url: string;
  state: string;
  head: string;
  title: string;
  body: string;
  headRefOid: string;
  isCrossRepository: boolean;
}

/** A fake `gh`: pull requests and checks kept in memory. `merge` is answered but recorded. */
export class FakeGitHub {
  readonly prs: FakePr[] = [];
  checks: { name: string; state: string; bucket: string; link?: string }[] = [
    { name: "SonarQube quality gate", state: "SUCCESS", bucket: "pass" },
  ];
  /** Actions jobs by ID, answered to `gh api repos/<repo>/actions/jobs/<id>`. */
  jobs: Record<string, { steps: { name: string; number: number; conclusion: string | null }[] }> =
    {};
  /** The commit a branch points at on the remote (what GitHub would show as the PR's head). */
  shaOf: (branch: string) => string = () => "";

  handle(args: readonly string[]): { exitCode: number; stdout: string; stderr: string } {
    const flag = (name: string): string => args[args.indexOf(name) + 1] ?? "";
    if (args[0] === "api") {
      const job = new RegExp(`^repos/${GITHUB_REPO}/actions/jobs/(\\d+)$`).exec(args[1] ?? "");
      const found = job === null ? undefined : this.jobs[job[1] ?? ""];
      return found === undefined
        ? { exitCode: 1, stdout: "", stderr: `fake gh: HTTP 404 for ${args[1] ?? ""}` }
        : { exitCode: 0, stdout: JSON.stringify(found), stderr: "" };
    }
    if (!args.includes("--repo"))
      return { exitCode: 1, stdout: "", stderr: "fake gh: every call needs --repo" };
    if (args[0] === "pr" && args[1] === "list") {
      const state = flag("--state").toUpperCase();
      const found = this.prs.filter(
        (p) => p.head === flag("--head") && (state === "ALL" || p.state === state),
      );
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          found.map(({ number, url, state: s, head, headRefOid, isCrossRepository }) => ({
            number,
            url,
            state: s,
            // "" in a seeded pull request: whatever the branch points at now.
            headRefOid: headRefOid === "" ? this.shaOf(head) : headRefOid,
            isCrossRepository,
          })),
        ),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "create") {
      const number = this.prs.length + 1;
      const url = `https://github.test/night-watch/pull/${String(number)}`;
      const head = flag("--head");
      this.prs.push({
        number,
        url,
        state: "OPEN",
        head,
        title: flag("--title"),
        body: readFileSync(flag("--body-file"), "utf8"),
        headRefOid: this.shaOf(head),
        isCrossRepository: false,
      });
      return { exitCode: 0, stdout: `${url}\n`, stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return { exitCode: 0, stdout: JSON.stringify(this.checks), stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `fake gh: unsupported ${args.join(" ")}` };
  }
}

/** Real commands, except `gh`, which goes to the fake; every command is recorded. */
export function fakeExec(github: FakeGitHub, records: ExecRecord[]): Exec {
  const inner: Exec = (command, args, options) =>
    command === "gh"
      ? Promise.resolve({ ...github.handle(args), timedOut: false })
      : nodeExec(command, args, options);
  return recordingExec(inner, records);
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (c: Buffer) => chunks.push(c));
    request.on("end", () => {
      resolve(Buffer.concat(chunks).toString("latin1"));
    });
  });
}

/**
 * A fake demo shop started for the worktree. Without the fix file it has no lockout; with
 * `MODE=lockout` it refuses an account after 5 failed logins; with `MODE=block-all` it refuses
 * every login (a bad fix that also blocks students).
 */
export const fakeShopLauncher: ShopLauncher = async (worktree) => {
  const file = join(worktree, FIX_FILE);
  const mode = existsSync(file)
    ? (/MODE=([a-z-]+)/.exec(readFileSync(file, "utf8"))?.[1] ?? "none")
    : "none";
  const users = new Map<string, string>();
  const failures = new Map<string, number>();
  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  const route = (url: string, body: Record<string, string>): [number, unknown] => {
    if (url === "/shops") return [200, { shops: [{ id: "shop-a" }] }];
    if (url === "/auth/register") {
      users.set(body.username ?? "", body.password ?? "");
      return [201, {}];
    }
    if (url === "/auth/login") {
      const name = body.username ?? "";
      if (mode === "block-all" || (mode === "lockout" && (failures.get(name) ?? 0) >= 5))
        return [429, { error: "too_many_requests" }];
      if (users.get(name) === body.password) return [200, { token: "t" }];
      failures.set(name, (failures.get(name) ?? 0) + 1);
      return [401, { error: "invalid_credentials" }];
    }
    if (url === "/upload" || url === "/orders") return [201, {}];
    return [404, {}];
  };
  const server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      const body =
        req.headers["content-type"] === "application/json"
          ? (JSON.parse(raw) as Record<string, string>)
          : {};
      const [status, answer] = route(req.url ?? "/", body);
      send(res, status, answer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
};

/** The real git, resolved once from trusted directories (never looked up in PATH per call). */
const GIT = requireBinary("git");

/**
 * The PATH the tests' child processes get: the fixed system directories plus the directories of
 * the running Node.js and of git (the fake Tirion is a Node script; its tamper mode runs git).
 */
export const TEST_PATH = fixedPath([process.execPath, GIT]);

/** The repository the fake `gh` pretends to be. */
export const GITHUB_REPO = "night-watch-test/demo";

/** The commit `branch` points at in the fixture's remote, or "" when it has none. */
export function remoteSha(fixture: GitFixture, branch: string): string {
  try {
    return execFileSync(GIT, ["rev-parse", `refs/heads/${branch}`], {
      cwd: fixture.remote,
      env: { PATH: TEST_PATH },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export function fixerConfig(
  fixture: GitFixture,
  overrides: Partial<FixerConfig> = {},
): FixerConfig {
  return {
    enabled: true,
    model: "claude-opus-5-5",
    timeoutSeconds: 60,
    maxRunsPerNight: 10,
    retries: 1,
    requireVortex: true,
    githubRepo: GITHUB_REPO,
    gitRemote: "origin",
    prBase: "main",
    repoDir: fixture.repo,
    fixesDir: fixture.fixesDir,
    sonarCheck: "SonarQube quality gate",
    gateWaitSeconds: 60,
    gatePollSeconds: 1,
    checkTimeoutSeconds: 60,
    testTimeoutMs: 60_000,
    ...overrides,
  };
}

/**
 * The lease identity of a process restarted after a crash: another pid on this host, and the
 * crashed owner (this test process) counts as gone, so its lease can be taken over at once.
 */
export function restartedProcess(): LeaseOptions {
  return {
    owner: {
      id: `restarted-${String(process.pid)}`,
      host: hostname(),
      pid: process.pid + 1_000_000,
    },
    ttlMs: DEFAULT_LEASE_TTL_MS,
    isAlive: () => false,
  };
}

export interface FixerHarness {
  readonly deps: FixerDeps;
  readonly github: FakeGitHub;
  readonly records: ExecRecord[];
  readonly logs: string[];
}

/** Fixer dependencies wired to the fakes. `mode` is the fake Tirion's behaviour. */
export function fixerHarness(
  db: Db,
  fixture: GitFixture,
  options: {
    mode?: string;
    vortex?: "ready" | "missing";
    config?: Partial<FixerConfig>;
    github?: FakeGitHub;
    records?: ExecRecord[];
    graceSeconds?: number;
    journal?: OmegaDurableTaskJournalStore;
    lease?: LeaseOptions;
    drain?: AbortSignal;
    /** More variables for the fake Tirion (such as TIRION_FAKE_SLOW_MS). */
    tirionEnv?: Record<string, string>;
  } = {},
): FixerHarness {
  const github = options.github ?? new FakeGitHub();
  github.shaOf = (branch) => remoteSha(fixture, branch);
  const records = options.records ?? [];
  const exec = fakeExec(github, records);
  const logs: string[] = [];
  const env = {
    PATH: TEST_PATH,
    HOME: process.env.HOME ?? "",
    TIRION_FAKE_MODE: options.mode ?? "good",
    TIRION_FAKE_VORTEX: options.vortex ?? "ready",
    TIRION_FAKE_LOG: fixture.tirionLog,
    ANTHROPIC_API_KEY: "must-not-reach-tirion",
    ...options.tirionEnv,
  };
  const deps: FixerDeps = {
    db,
    config: fixerConfig(fixture, options.config),
    exec,
    git: new Git(exec, process.env),
    github: new GitHub(exec, GITHUB_REPO, process.env),
    remoteUrl: fixture.remote,
    tirion: {
      command: process.execPath,
      commandArgs: [fixture.fakeTirion],
      env,
      ...(options.graceSeconds === undefined ? {} : { graceSeconds: options.graceSeconds }),
    },
    judge: {
      exec,
      checks: [{ name: "tests", command: process.execPath, args: ["-e", "process.exit(0)"] }],
      formatCheck: () => ({
        name: "format",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      }),
      launchShop: fakeShopLauncher,
      checkTimeoutMs: 30_000,
      env: { PATH: process.env.PATH ?? "" },
    },
    rush: fixtureLines("student-rush"),
    now: Date.now,
    sleep: () => Promise.resolve(),
    log: (message) => logs.push(message),
    ...(options.journal === undefined ? {} : { journal: options.journal }),
    ...(options.lease === undefined ? {} : { lease: options.lease }),
    ...(options.drain === undefined ? {} : { drain: options.drain }),
  };
  return { deps, github, records, logs };
}

/** Runs the incident workflow on a password-guessing incident, so a `fix_requested` is recorded. */
export async function passwordGuessingIncident(db: Db): Promise<number> {
  const policy = testThresholds().policy;
  const incidentId = seedIncident(db, {
    signals: signals({ top_path: "/auth/login", failed_logins: 40, login_attempts: 40 }),
  });
  const guessing: Analysis = {
    verdict: "attack",
    confidence: 0.95,
    attack_type: "password_guessing",
    evidence: "40 failed logins.",
  };
  const model = scriptedAgents({
    analyse: () => guessing,
    propose: () => ({ action: "request_fix", duration_seconds: 0, reason: "Login needs a limit." }),
  });
  const advisors = new Advisors({
    provider: model,
    budget: new ModelBudget(db, { perIncident: 100, perHour: 100 }),
    policy,
  });
  const responder = new Responder(db, { client: undefined });
  await createIncidentRunner({ deps: { db, advisors, responder, policy, now: Date.now } }).run(
    incidentId,
  );
  return incidentId;
}
