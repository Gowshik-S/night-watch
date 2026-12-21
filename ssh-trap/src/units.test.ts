import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AddressRanges, sshActionResponseSchema, sshLogLineSchema } from "@night-watch/shared";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_IDENT, identSoftware, parseWeakPairs, readSshTrapConfig } from "./config.js";
import { buildControlApp } from "./control.js";
import {
  ED25519_KEY_FILE,
  MAX_KEY_ATTEMPTS,
  RSA_KEY_FILE,
  createReadableKey,
  generateHostKey,
  isReadableKey,
  loadHostKeys,
  type HostKeyKind,
} from "./host-keys.js";
import { FORGET_AFTER_MS, RestrictionStore, STATE_FILE } from "./restrictions.js";
import { passwordHash, printable, sanitise } from "./sanitise.js";
import { SshLog } from "./ssh-log.js";
import { TOKEN, cleanTempDirs, tempDir } from "./testing/client.js";

afterAll(cleanTempDirs);

const T0 = Date.parse("2026-12-22T01:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
/**
 * Looks like an OpenSSH key but its body is truncated, so ssh2 can't parse it. The label is built
 * from parts so the test holds no literal key header for secret scanners to flag.
 */
const KEY_LABEL = ["OPENSSH", "PRIVATE", "KEY"].join(" ");
const BAD_KEY = `-----BEGIN ${KEY_LABEL}-----\nb3BlbnNzaA==\n-----END ${KEY_LABEL}-----\n`;

describe("config", () => {
  it("has safe defaults", () => {
    const config = readSshTrapConfig({});
    expect(config).toMatchObject({
      sshPort: 2222,
      sshHost: "127.0.0.1",
      ident: DEFAULT_IDENT,
      hostname: "web-prod-01",
      maxAuthTries: 6,
      authDelayMinMs: 300,
      authDelayMaxMs: 900,
      controlPort: 3200,
      token: undefined,
    });
    expect(config.tokenProblem).toBe("NW_INTERNAL_TOKEN is not set");
    expect(config.weakPairs).toContainEqual({ username: "root", password: "123456" });
    expect(config.allowlist.has("100.100.1.1")).toBe(true);
    expect(config.allowlist.has("127.0.0.1")).toBe(true);
    expect(config.allowlist.has("203.0.113.9")).toBe(false);
  });

  it("reads overrides and refuses bad values", () => {
    const config = readSshTrapConfig({
      NW_SSH_TRAP_IDENT: "SSH-2.0-OpenSSH_8.9p1",
      NW_SSH_TRAP_WEAK_PAIRS: "pi:rasp:berry, admin:1234",
      NW_SSH_ALLOWLIST: "10.0.0.0/8",
      NW_INTERNAL_TOKEN: ` ${TOKEN} `,
      PORT: "4000",
    });
    expect(identSoftware(config.ident)).toBe("OpenSSH_8.9p1");
    expect(identSoftware("OpenSSH_1")).toBe("OpenSSH_1");
    expect(config.weakPairs).toEqual([
      { username: "pi", password: "rasp:berry" },
      { username: "admin", password: "1234" },
    ]);
    expect(config.allowlist.has("127.0.0.1")).toBe(false);
    expect(config.token).toBe(TOKEN);
    expect(config.controlPort).toBe(4000);
    expect(() => parseWeakPairs("root")).toThrow(/user:password/);
    expect(() => parseWeakPairs(":x")).toThrow();
    expect(() => readSshTrapConfig({ NW_SSH_TRAP_IDENT: "bad\u0001" })).toThrow();
    expect(() => readSshTrapConfig({ NW_SSH_TRAP_HOSTNAME: "Bad Host" })).toThrow();
    expect(() =>
      readSshTrapConfig({
        NW_SSH_TRAP_AUTH_DELAY_MIN_MS: "500",
        NW_SSH_TRAP_AUTH_DELAY_MAX_MS: "100",
      }),
    ).toThrow(/at least/);
  });
});

describe("sanitising", () => {
  it("keeps log text printable, redacted and short", () => {
    expect(printable("a\u0000b\u00e9c\n")).toBe("a?b?c?");
    expect(sanitise("x".repeat(500), 200)).toHaveLength(200);
    expect(sanitise("mysql -u root password=hunter2", 200)).not.toContain("hunter2");
  });

  it("hashes passwords short, salted and stable", () => {
    const salt = Buffer.alloc(32, 1);
    expect(passwordHash("123456", salt)).toMatch(/^[0-9a-f]{12}$/);
    expect(passwordHash("123456", salt)).toBe(passwordHash("123456", salt));
    expect(passwordHash("123456", Buffer.alloc(32, 2))).not.toBe(passwordHash("123456", salt));
  });
});

describe("host keys", () => {
  it("creates ed25519 and RSA keys once, mode 0600, and keeps them", () => {
    const dir = tempDir();
    const first = loadHostKeys(dir);
    expect(first.created).toBe(true);
    expect(first.keys).toHaveLength(2);
    expect(first.keys[0]).toContain(`BEGIN ${KEY_LABEL}`);
    for (const file of [ED25519_KEY_FILE, RSA_KEY_FILE])
      expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    const second = loadHostKeys(dir);
    expect(second.created).toBe(false);
    expect(second.keys).toEqual(first.keys);
    expect(second.salt.equals(first.salt)).toBe(true);
  });

  it("replaces a key file it can't read with a fresh one, mode 0600, and reports it", () => {
    const dir = tempDir();
    const first = loadHostKeys(dir);
    expect(first.replaced).toEqual([]);
    writeFileSync(join(dir, RSA_KEY_FILE), "not a key", { mode: 0o644 });
    const second = loadHostKeys(dir);
    expect(second.replaced).toEqual([RSA_KEY_FILE]);
    expect(second.created).toBe(false);
    expect(second.keys[0]).toBe(first.keys[0]);
    const onDisk = readFileSync(join(dir, RSA_KEY_FILE), "utf8");
    expect(onDisk).toBe(second.keys[1]);
    expect(isReadableKey(onDisk)).toBe(true);
    expect(statSync(join(dir, RSA_KEY_FILE)).mode & 0o777).toBe(0o600);
    const third = loadHostKeys(dir);
    expect(third.replaced).toEqual([]);
    expect(third.keys).toEqual(second.keys);
  });

  it("only writes a key that parses, generating again when one doesn't", () => {
    const dir = tempDir();
    const calls: HostKeyKind[] = [];
    const generate = (kind: HostKeyKind): string => {
      calls.push(kind);
      return calls.filter((k) => k === kind).length === 1 ? BAD_KEY : generateHostKey(kind);
    };
    const loaded = loadHostKeys(dir, { generate });
    expect(calls).toEqual(["ed25519", "ed25519", "rsa", "rsa"]);
    expect(loaded.created).toBe(true);
    for (const [i, file] of [ED25519_KEY_FILE, RSA_KEY_FILE].entries()) {
      const onDisk = readFileSync(join(dir, file), "utf8");
      expect(onDisk).toBe(loaded.keys[i]);
      expect(isReadableKey(onDisk)).toBe(true);
    }
  });

  it("gives up after a bounded number of tries and writes no key", () => {
    let calls = 0;
    const generate = (): string => {
      calls++;
      return BAD_KEY;
    };
    expect(() => createReadableKey("ed25519", generate, 3)).toThrow(/after 3 tries/);
    expect(calls).toBe(3);
    const dir = tempDir();
    expect(() => loadHostKeys(dir, { generate })).toThrow(/no readable ed25519 host key/);
    expect(calls).toBe(3 + MAX_KEY_ATTEMPTS);
    expect(existsSync(join(dir, ED25519_KEY_FILE))).toBe(false);
  });
});

describe("restriction store", () => {
  it("applies blocks idempotently by action_id and reports their state", () => {
    let now = T0;
    const store = new RestrictionStore(tempDir(), () => now);
    const applied = store.apply("ssh_block", "203.0.113.9", "a1", iso(T0 + 60_000));
    expect(applied.status).toBe("applied");
    expect(store.apply("ssh_block", "203.0.113.9", "a1", iso(T0 + 60_000))).toMatchObject({
      status: "unchanged",
      state: "active",
    });
    expect(store.apply("ssh_block", "203.0.113.10", "a1", iso(T0 + 60_000))).toMatchObject({
      status: "conflict",
    });
    expect(store.apply("ssh_block", "203.0.113.9", "past", iso(T0 - 1))).toMatchObject({
      status: "unchanged",
      state: "expired",
    });
    expect(store.apply("ssh_block", "203.0.113.9", "far", iso(T0 + 2 * 86_400_000))).toMatchObject({
      status: "invalid",
    });
    expect(store.blockOn("203.0.113.9")?.action_id).toBe("a1");
    expect(store.byAction("nope").state).toBe("unknown");

    store.apply("ssh_block", "203.0.113.9", "a2", iso(T0 + 120_000));
    expect(store.byAction("a1").state).toBe("replaced");
    expect(store.blocks().map((b) => b.action_id)).toEqual(["a2"]);
    expect(store.remove("203.0.113.9")).toBe(true);
    expect(store.remove("203.0.113.9")).toBe(false);
    expect(store.byAction("a2").state).toBe("removed");

    store.apply("ssh_lockdown", "ignored", "l1", iso(T0 + 30_000));
    expect(store.lockdown()?.address).toBe("*");
    expect(store.blocks()).toEqual([]);
    now = T0 + 30_000;
    expect(store.lockdown()).toBeUndefined();
    expect(store.byAction("l1").state).toBe("expired");
    now = T0 + 30_000 + FORGET_AFTER_MS;
    store.prune();
    expect(store.byAction("l1").state).toBe("unknown");
  });

  it("survives a restart and still expires on time", () => {
    const dir = tempDir();
    let now = T0;
    const first = new RestrictionStore(dir, () => now);
    first.apply("ssh_block", "203.0.113.9", "b1", iso(T0 + 60_000));
    first.apply("ssh_block", "198.51.100.7", "b2", iso(T0 + 10_000));
    first.remove("198.51.100.7");
    first.apply("ssh_lockdown", "*", "l1", iso(T0 + 20_000));
    expect(existsSync(join(dir, STATE_FILE))).toBe(true);
    expect(statSync(join(dir, STATE_FILE)).mode & 0o777).toBe(0o600);

    const second = new RestrictionStore(dir, () => now);
    expect(second.blockOn("203.0.113.9")?.action_id).toBe("b1");
    expect(second.blockOn("198.51.100.7")).toBeUndefined();
    expect(second.byAction("b2").state).toBe("removed");
    expect(second.lockdown()?.action_id).toBe("l1");
    now = T0 + 60_000;
    const third = new RestrictionStore(dir, () => now);
    expect(third.blocks()).toEqual([]);
    expect(third.byAction("b1").state).toBe("expired");
    const stop = third.startSweeper(5);
    stop();
  });

  it("refuses a damaged state file", () => {
    const dir = tempDir();
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({ version: 2 }));
    expect(() => new RestrictionStore(dir)).toThrow(/not a valid restrictions file/);
  });
});

describe("ssh log", () => {
  const line = (n: number) => ({
    ts: iso(T0 + n),
    session: `s-${String(n)}`,
    address: "203.0.113.9",
    port: 40000,
    event: "connect" as const,
  });

  it("writes valid lines into rotating, capped segments that continue after a restart", () => {
    const dir = tempDir();
    const log = new SshLog(dir, "0123456789abcdef", 1024, 3);
    for (let i = 0; i < 40; i += 1) log.write(line(i));
    expect(log.health()).toMatchObject({ ok: true, lines_written: 40, lines_dropped: 0 });
    log.close();
    log.close();
    log.write(line(99));
    const names = readdirSync(dir).sort();
    expect(names).toHaveLength(3);
    const last =
      readFileSync(join(dir, names.at(-1) ?? ""), "utf8")
        .trim()
        .split("\n")
        .at(-1) ?? "";
    const parsed = sshLogLineSchema.parse(JSON.parse(last));
    expect(parsed).toMatchObject({ boot_id: "0123456789abcdef", seq: 39, event: "connect" });

    const next = new SshLog(dir, "fedcba9876543210", 1024, 3);
    next.write(line(1));
    next.close();
    const after = readdirSync(dir).sort((a, b) => a.slice(-14).localeCompare(b.slice(-14)));
    expect(after.at(-1)).toMatch(/^ssh-fedcba9876543210-\d{8}\.jsonl$/);
    expect(after).toHaveLength(3);
  });
});

describe("control API", () => {
  function app(token: string | undefined) {
    const kicked: string[] = [];
    const restrictions = new RestrictionStore(tempDir());
    const control = buildControlApp({
      restrictions,
      kick: (address) => {
        kicked.push(address);
        return 2;
      },
      allowlist: AddressRanges.parse("100.64.0.0/10,127.0.0.0/8"),
      token,
      bootId: "0123456789abcdef",
      health: () => ({ connections: 0 }),
    });
    return { control, kicked, restrictions };
  }
  const auth = { authorization: `Bearer ${TOKEN}` };
  const soon = () => iso(Date.now() + 60_000);

  it("answers /health without a token and nothing else", async () => {
    const { control } = app(TOKEN);
    const health = await control.inject({ method: "GET", url: "/health" });
    expect(health.json()).toMatchObject({
      service: "ssh-trap",
      status: "ok",
      boot_id: "0123456789abcdef",
    });
    for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: TOKEN }])
      expect(
        (await control.inject({ method: "GET", url: "/internal/ssh/blocks", headers })).statusCode,
      ).toBe(401);
    const off = app(undefined).control;
    expect(
      (await off.inject({ method: "GET", url: "/internal/ssh/blocks", headers: auth })).statusCode,
    ).toBe(401);
    expect((await control.inject({ method: "GET", url: "/nope", headers: auth })).statusCode).toBe(
      404,
    );
  });

  it("blocks an address idempotently, kicking its sessions once", async () => {
    const { control, kicked } = app(TOKEN);
    const put = () =>
      control.inject({
        method: "PUT",
        url: "/internal/ssh/blocks/::ffff:203.0.113.9",
        headers: auth,
        payload: { action_id: "act-1", expires_at: soon() },
      });
    const first = await put();
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ applied: true, state: "active", kicked: 2 });
    expect(sshActionResponseSchema.parse(first.json()).restriction?.address).toBe("203.0.113.9");
    const again = await put();
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ applied: false, state: "active", kicked: 0 });
    expect(kicked).toEqual(["203.0.113.9"]);
    const state = await control.inject({
      method: "GET",
      url: "/internal/ssh/blocks",
      headers: auth,
    });
    expect(state.json()).toMatchObject({ blocks: [{ action_id: "act-1" }], lockdown: null });
    const byAction = await control.inject({
      method: "GET",
      url: "/internal/ssh/actions/act-1",
      headers: auth,
    });
    expect(byAction.json()).toMatchObject({ state: "active", applied: false });
    const conflict = await control.inject({
      method: "PUT",
      url: "/internal/ssh/blocks/203.0.113.10",
      headers: auth,
      payload: { action_id: "act-1", expires_at: soon() },
    });
    expect(conflict.statusCode).toBe(409);
    const removed = await control.inject({
      method: "DELETE",
      url: "/internal/ssh/blocks/203.0.113.9",
      headers: auth,
    });
    expect(removed.json()).toEqual({ boot_id: "0123456789abcdef", removed: true });
  });

  it("refuses bad requests and allowlisted addresses", async () => {
    const { control, kicked } = app(TOKEN);
    const bad = [
      { url: "/internal/ssh/blocks/not-an-ip", payload: { action_id: "a", expires_at: soon() } },
      { url: "/internal/ssh/blocks/203.0.113.9", payload: { action_id: "a" } },
      {
        url: "/internal/ssh/blocks/203.0.113.9",
        payload: { action_id: "a", expires_at: soon(), x: 1 },
      },
      { url: "/internal/ssh/blocks/100.100.1.1", payload: { action_id: "a", expires_at: soon() } },
      {
        url: "/internal/ssh/blocks/203.0.113.9",
        payload: { action_id: "a", expires_at: iso(Date.now() + 3 * 86_400_000) },
      },
    ];
    for (const { url, payload } of bad)
      expect(
        (await control.inject({ method: "PUT", url, headers: auth, payload })).statusCode,
      ).toBe(400);
    const notJson = await control.inject({
      method: "PUT",
      url: "/internal/ssh/lockdown",
      headers: { ...auth, "content-type": "text/plain" },
      payload: "x",
    });
    // Fastify parses text/plain, so the body reaches validation and fails it like any bad body.
    expect(notJson.statusCode).toBe(400);
    expect(kicked).toEqual([]);
    const kick = await control.inject({
      method: "POST",
      url: "/internal/ssh/kick/203.0.113.9",
      headers: auth,
    });
    expect(kick.json()).toEqual({ boot_id: "0123456789abcdef", kicked: 2 });
  });

  it("starts and ends a lockdown", async () => {
    const { control, restrictions } = app(TOKEN);
    const put = await control.inject({
      method: "PUT",
      url: "/internal/ssh/lockdown",
      headers: auth,
      payload: { action_id: "lock-1", expires_at: soon() },
    });
    expect(put.statusCode).toBe(201);
    expect(restrictions.lockdown()?.action_id).toBe("lock-1");
    const removed = await control.inject({
      method: "DELETE",
      url: "/internal/ssh/lockdown",
      headers: auth,
    });
    expect(removed.json()).toMatchObject({ removed: true });
  });
});
