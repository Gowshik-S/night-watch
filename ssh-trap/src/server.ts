import { randomBytes } from "node:crypto";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  normaliseAddress,
  type AddressRanges,
  type SshEndReason,
  type SshRefusalReason,
} from "@night-watch/shared";
// ssh2 is CommonJS without named exports Node can detect: use its default export.
import ssh2, { type AuthContext, type Connection, type Server as SshServer } from "ssh2";
import { warningText, type AddressWatch } from "./address-watch.js";
import { identSoftware, type SshTrapConfig, type WeakPair } from "./config.js";
import { buildFakeFs, type FakeNode } from "./fake-fs.js";
import type { RestrictionStore } from "./restrictions.js";
import { passwordHash, printable, sanitise } from "./sanitise.js";
import { serveSession } from "./session.js";
import { fsForUser } from "./shell-context.js";
import type { SshLog } from "./ssh-log.js";
import { FAKE_UPTIME_MS } from "./system-info.js";

export type DecoyLimits = Pick<
  SshTrapConfig,
  | "ident"
  | "hostname"
  | "authDelayMinMs"
  | "authDelayMaxMs"
  | "maxAuthTries"
  | "maxConnections"
  | "maxPerAddress"
  | "handshakeTimeoutMs"
  | "sessionMaxMs"
  | "idleTimeoutMs"
  | "maxInputBytes"
>;

export interface DecoyOptions extends DecoyLimits {
  readonly hostKeys: readonly string[];
  readonly salt: Buffer;
  readonly weakPairs: readonly WeakPair[];
  readonly allowlist: AddressRanges;
  readonly log: SshLog;
  readonly restrictions: RestrictionStore;
  readonly now?: () => number;
  readonly random?: () => number;
  /** Waits (auth delays, pretend timeouts); tests shorten it. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Public mode: warns about connections from private or Docker gateway addresses. */
  readonly addressWatch?: AddressWatch;
  /** Where those warnings are printed too (the container log). */
  readonly warn?: (line: string) => void;
}

/** The methods a client is told it may still try (what a default OpenSSH server offers). */
const METHODS: ("publickey" | "password")[] = ["publickey", "password"];
/** Session channels one connection may open. */
export const MAX_SESSIONS_PER_CONNECTION = 4;
/** Commands logged per connection; more still run but are not logged. */
export const MAX_LOGGED_COMMANDS = 500;
/** At most one `refused` line per address in this time, so a reconnect loop can't flood the log. */
export const REFUSAL_LOG_INTERVAL_MS = 10_000;

interface Conn {
  readonly id: string;
  /** `ip|port` as the socket reports it: how the SSH header finds its connection. */
  readonly key: string;
  readonly address: string;
  readonly port: number;
  readonly allowlisted: boolean;
  readonly socket: Socket;
  readonly startMs: number;
  ident: string | null;
  client: Connection | undefined;
  authAttempts: number;
  failures: number;
  authenticated: boolean;
  user: string;
  loginMs: number;
  commands: number;
  bytesIn: number;
  sessions: number;
  ended: boolean;
  readonly timers: NodeJS.Timeout[];
  idle: NodeJS.Timeout | undefined;
}

const noop = (): void => undefined;

function authMethod(
  method: AuthContext["method"],
): "password" | "publickey" | "keyboard-interactive" | "other" {
  if (method === "password" || method === "publickey" || method === "keyboard-interactive")
    return method;
  return "other";
}

/**
 * The decoy SSH server. Its own TCP listener checks every new connection first (lockdown, block,
 * connection caps) and closes refused ones before the SSH handshake; the rest are handed to an ssh2
 * server that looks like OpenSSH on Ubuntu. Every handler is guarded: a failing session ends that
 * connection, never the server.
 */
export class DecoyServer {
  private readonly tcp: NetServer;
  private readonly ssh: SshServer;
  private readonly conns = new Map<string, Conn>();
  /** Connections waiting for their SSH header, by `ip|port`. */
  private readonly pending = new Map<string, Conn>();
  private readonly lastRefusal = new Map<string, number>();
  private readonly fs: ReadonlyMap<string, FakeNode>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly bootMs: number;

  constructor(private readonly options: DecoyOptions) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? ((ms) => delay(ms).then(noop));
    this.bootMs = this.now() - FAKE_UPTIME_MS;
    this.fs = buildFakeFs(options.hostname);
    this.ssh = new ssh2.Server(
      { hostKeys: [...options.hostKeys], ident: identSoftware(options.ident) },
      (client, info) => {
        const key = `${info.ip}|${String(info.port)}`;
        const conn = this.pending.get(key);
        if (conn === undefined) {
          client.end();
          return;
        }
        this.pending.delete(key);
        conn.ident = printable(info.header.identRaw).slice(0, 120);
        conn.client = client;
        this.wire(conn, client);
      },
    );
    this.tcp = createServer((socket) => {
      try {
        this.accept(socket);
      } catch {
        socket.destroy();
      }
    });
    // A hard backstop beside the per-connection checks.
    this.tcp.maxConnections = options.maxConnections + 16;
    this.tcp.on("error", noop);
  }

  /** Starts listening; resolves with the port. */
  listen(port: number, host: string): Promise<number> {
    return new Promise((resolve, reject) => {
      this.tcp.once("error", reject);
      this.tcp.listen(port, host, () => {
        this.tcp.off("error", reject);
        const address = this.tcp.address();
        resolve(typeof address === "object" && address !== null ? address.port : port);
      });
    });
  }

  /** Open connections now. */
  connections(): number {
    return this.conns.size;
  }

  /** Ends every connection from `address` (never an allowlisted one); returns how many. */
  kick(address: string): number {
    const normal = normaliseAddress(address);
    if (normal === undefined || this.options.allowlist.has(normal)) return 0;
    const victims = [...this.conns.values()].filter((c) => c.address === normal);
    for (const conn of victims) this.end(conn, "kicked");
    return victims.length;
  }

  /** Stops accepting connections and ends the open ones. Safe to call twice. */
  close(): Promise<void> {
    return new Promise((resolve) => {
      for (const conn of [...this.conns.values()]) this.end(conn, "shutdown");
      if (!this.tcp.listening) {
        resolve();
        return;
      }
      this.tcp.close(() => {
        resolve();
      });
    });
  }

  private base(conn: Conn) {
    return {
      ts: new Date(this.now()).toISOString(),
      session: conn.id,
      address: conn.address,
      port: conn.port,
      ...(conn.allowlisted ? { allowlisted: true as const } : {}),
    };
  }

  private refusal(address: string, allowlisted: boolean): SshRefusalReason | undefined {
    if (!allowlisted) {
      if (this.options.restrictions.lockdown() !== undefined) return "lockdown";
      if (this.options.restrictions.blockOn(address) !== undefined) return "blocked";
    }
    if (this.conns.size >= this.options.maxConnections) return "too_many";
    const fromAddress = [...this.conns.values()].filter((c) => c.address === address).length;
    return fromAddress >= this.options.maxPerAddress ? "per_address" : undefined;
  }

  private accept(socket: Socket): void {
    socket.on("error", noop);
    const address = normaliseAddress(socket.remoteAddress);
    if (address === undefined) {
      socket.destroy();
      return;
    }
    const allowlisted = this.options.allowlist.has(address);
    const conn: Conn = {
      id: `s-${randomBytes(6).toString("hex")}`,
      key: `${socket.remoteAddress ?? ""}|${String(socket.remotePort ?? 0)}`,
      address,
      port: socket.remotePort ?? 0,
      allowlisted,
      socket,
      startMs: this.now(),
      ident: null,
      client: undefined,
      authAttempts: 0,
      failures: 0,
      authenticated: false,
      user: "",
      loginMs: 0,
      commands: 0,
      bytesIn: 0,
      sessions: 0,
      ended: false,
      timers: [],
      idle: undefined,
    };
    this.warnAbout(conn);
    const refused = this.refusal(address, allowlisted);
    if (refused !== undefined) {
      this.logRefusal(conn, refused);
      socket.destroy();
      return;
    }
    this.conns.set(conn.id, conn);
    this.pending.set(conn.key, conn);
    this.options.log.write({ ...this.base(conn), event: "connect" });
    conn.timers.push(
      setTimeout(() => {
        if (!conn.authenticated) this.end(conn, "handshake_timeout");
      }, this.options.handshakeTimeoutMs),
      setTimeout(() => {
        this.end(conn, "max_duration");
      }, this.options.sessionMaxMs),
    );
    this.touch(conn);
    socket.once("close", () => {
      this.end(conn, "client_closed");
    });
    this.ssh.injectSocket(socket);
    socket.on("data", (chunk: Buffer) => {
      conn.bytesIn += chunk.length;
      this.touch(conn);
      if (conn.bytesIn > this.options.maxInputBytes) this.end(conn, "input_limit");
    });
  }

  /** Public mode: a connection from a private or Docker gateway address gets a warning. */
  private warnAbout(conn: Conn): void {
    const warning = this.options.addressWatch?.check(conn.address);
    if (warning === undefined) return;
    this.options.log.write({
      ...this.base(conn),
      event: "address_warning",
      gateway: warning.gateway,
    });
    this.options.warn?.(warningText(warning.address, warning.gateway));
  }

  private logRefusal(conn: Conn, reason: SshRefusalReason): void {
    const last = this.lastRefusal.get(conn.address);
    const nowMs = this.now();
    if (last !== undefined && nowMs - last < REFUSAL_LOG_INTERVAL_MS) return;
    this.lastRefusal.set(conn.address, nowMs);
    if (this.lastRefusal.size > 10_000) this.lastRefusal.clear();
    this.options.log.write({ ...this.base(conn), event: "refused", reason });
  }

  /** Restarts the idle timer. */
  private touch(conn: Conn): void {
    if (conn.ended) return;
    if (conn.idle !== undefined) clearTimeout(conn.idle);
    conn.idle = setTimeout(() => {
      this.end(conn, "idle_timeout");
    }, this.options.idleTimeoutMs);
  }

  /** Runs `work`; any failure ends this connection only. */
  private guard(conn: Conn, work: () => void): void {
    try {
      work();
    } catch {
      this.end(conn, "error");
    }
  }

  private wire(conn: Conn, client: Connection): void {
    client.on("error", noop);
    client.on("authentication", (ctx) => {
      this.guard(conn, () => {
        this.authenticate(conn, ctx);
      });
    });
    client.on("ready", () => {
      conn.authenticated = true;
    });
    client.on("session", (accept, reject) => {
      this.guard(conn, () => {
        if (conn.sessions >= MAX_SESSIONS_PER_CONNECTION) {
          reject();
          return;
        }
        conn.sessions += 1;
        this.serve(conn, accept());
      });
    });
    // tcpip, streamlocal and global requests (port forwarding) have no listener, so ssh2 refuses them.
  }

  private authenticate(conn: Conn, ctx: AuthContext): void {
    if (conn.ended) return;
    // `none` is how a client asks which methods exist; OpenSSH does not count it as a try.
    if (ctx.method === "none") {
      ctx.reject(METHODS);
      return;
    }
    conn.authAttempts += 1;
    const username = sanitise(ctx.username, 64);
    const pair =
      ctx.method === "password"
        ? this.options.weakPairs.find(
            (p) => p.username === ctx.username && p.password === ctx.password,
          )
        : undefined;
    this.options.log.write({
      ...this.base(conn),
      event: "auth_attempt",
      ident: conn.ident,
      method: authMethod(ctx.method),
      username,
      ...(ctx.method === "password"
        ? {
            password_length: ctx.password.length,
            password_hash: passwordHash(ctx.password, this.options.salt),
          }
        : {}),
      success: pair !== undefined,
    });
    const { authDelayMinMs: min, authDelayMaxMs: max } = this.options;
    const wait = Math.round(min + Math.max(0, Math.min(1, this.random())) * (max - min));
    void this.sleep(wait).then(() => {
      this.guard(conn, () => {
        if (conn.ended) return;
        if (pair !== undefined) {
          conn.user = pair.username;
          conn.loginMs = this.now();
          this.options.log.write({
            ...this.base(conn),
            event: "auth_success",
            ident: conn.ident,
            username,
          });
          ctx.accept();
          return;
        }
        conn.failures += 1;
        if (conn.failures >= this.options.maxAuthTries) {
          this.end(conn, "auth_failures");
          return;
        }
        ctx.reject(METHODS);
      });
    });
  }

  private serve(conn: Conn, session: Parameters<typeof serveSession>[0]): void {
    serveSession(session, {
      ctx: {
        hostname: this.options.hostname,
        user: conn.user,
        fs: fsForUser(this.fs, conn.user),
        now: this.now,
        bootMs: this.bootMs,
        loginMs: conn.loginMs,
        from: conn.address,
      },
      onCommand: (via, command) => {
        conn.commands += 1;
        if (conn.commands > MAX_LOGGED_COMMANDS) return;
        this.options.log.write({
          ...this.base(conn),
          event: "command",
          via,
          command: sanitise(command, 200),
        });
      },
      onLogout: () => {
        // Let the exit status and channel close reach the client first.
        setTimeout(() => {
          this.end(conn, "logout");
        }, 50).unref();
      },
      wait: (ms) => this.sleep(ms),
      onError: () => {
        this.end(conn, "error");
      },
    });
  }

  private end(conn: Conn, reason: SshEndReason): void {
    if (conn.ended) return;
    conn.ended = true;
    for (const timer of conn.timers) clearTimeout(timer);
    if (conn.idle !== undefined) clearTimeout(conn.idle);
    this.conns.delete(conn.id);
    this.pending.delete(conn.key);
    this.options.log.write({
      ...this.base(conn),
      event: "session_end",
      ident: conn.ident,
      reason,
      duration_ms: Math.max(0, this.now() - conn.startMs),
      auth_attempts: conn.authAttempts,
      authenticated: conn.authenticated,
      commands: conn.commands,
      bytes_in: conn.bytesIn,
    });
    try {
      conn.client?.end();
    } catch {
      // Already closed.
    }
    if (conn.client === undefined || reason === "shutdown") conn.socket.destroy();
    else setTimeout(() => conn.socket.destroy(), 500).unref();
  }
}
