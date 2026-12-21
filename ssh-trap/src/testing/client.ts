/** Helpers for the ssh-trap's tests only (excluded from the build and from coverage). */
import { mkdtempSync, rmSync } from "node:fs";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ssh2, { type Client, type ClientChannel } from "ssh2";
import { start, type RunningSshTrap, type StartOptions } from "../main.js";

export const TOKEN = "ssh-trap-test-token-0123456789-abcdefghij";

const dirs: string[] = [];

export function tempDir(prefix = "nw-ssh-trap-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export function cleanTempDirs(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** Environment for a test decoy: random ports, fast auth, loopback NOT allowlisted. */
export function testEnv(root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NW_SSH_TRAP_PORT: "0",
    PORT: "0",
    NW_SSH_TRAP_KEY_DIR: join(root, "keys"),
    NW_SSH_TRAP_STATE_DIR: join(root, "state"),
    NW_SSH_TRAP_LOG_DIR: join(root, "logs"),
    NW_SSH_TRAP_AUTH_DELAY_MIN_MS: "0",
    NW_SSH_TRAP_AUTH_DELAY_MAX_MS: "5",
    NW_SSH_ALLOWLIST: "100.64.0.0/10",
    NW_INTERNAL_TOKEN: TOKEN,
    ...extra,
  };
}

/** Starts a decoy whose pretend waits are instant. */
export function startTestTrap(
  env: NodeJS.ProcessEnv,
  options: StartOptions = {},
): Promise<RunningSshTrap> {
  return start(env, { onSignals: false, sleep: () => Promise.resolve(), ...options });
}

export interface Login {
  readonly username: string;
  readonly password?: string;
  readonly port: number;
}

/** Connects and logs in; rejects with the client's error (e.g. "All configured authentication methods failed"). */
export function login(options: Login): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    client.on("ready", () => {
      resolve(client);
    });
    client.on("error", reject);
    client.connect({
      host: "127.0.0.1",
      port: options.port,
      username: options.username,
      ...(options.password === undefined ? {} : { password: options.password }),
      readyTimeout: 10_000,
    });
  });
}

/** The SHA-256 (hex) of the host key the server offers a client, read with the client's verifier. */
export function offeredHostKey(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    let seen = "";
    client.on("ready", () => {
      client.end();
      resolve(seen);
    });
    client.on("error", reject);
    client.connect({
      host: "127.0.0.1",
      port,
      username: "root",
      password: "123456",
      hostHash: "sha256",
      hostVerifier: (hash: string) => {
        seen = hash;
        return true;
      },
      readyTimeout: 10_000,
    });
  });
}

/** Resolves when the client's connection has closed. */
export function closed(client: Client): Promise<void> {
  return new Promise((resolve) => {
    client.on("close", () => {
      resolve();
    });
  });
}

/** Runs one exec request and collects its output and exit code. */
export function exec(
  client: Client,
  command: string,
): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      let out = "";
      let code: number | null = null;
      stream.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
      stream.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
      stream.on("exit", (status: number | null) => (code = status));
      stream.on("close", () => {
        resolve({ out, code });
      });
    });
  });
}

/** An interactive shell with a pty: send lines and wait for text to appear. */
export class ShellSession {
  output = "";
  private constructor(readonly stream: ClientChannel) {
    stream.on("data", (chunk: Buffer) => (this.output += chunk.toString("utf8")));
  }

  static open(client: Client): Promise<ShellSession> {
    return new Promise((resolve, reject) => {
      client.shell({ term: "xterm-256color", rows: 24, cols: 80 }, (error, stream) => {
        if (error !== undefined) reject(error);
        else resolve(new ShellSession(stream));
      });
    });
  }

  send(text: string): void {
    this.stream.write(text);
  }

  /** Waits until the output (after `from`) contains `text`. */
  async waitFor(text: string, from = 0, timeoutMs = 5000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (!this.output.slice(from).includes(text)) {
      if (Date.now() > deadline)
        throw new Error(
          `timed out waiting for ${JSON.stringify(text)} in ${JSON.stringify(this.output.slice(from))}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return this.output.slice(from);
  }
}

/** Reads the server's first line (its identification string) over a raw TCP connection. */
export function readIdent(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect(port, "127.0.0.1");
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      const end = data.indexOf("\r\n");
      if (end >= 0) {
        socket.destroy();
        resolve(data.slice(0, end));
      }
    });
    socket.on("error", reject);
    socket.on("close", () => {
      if (!data.includes("\r\n"))
        reject(new Error(`closed before the ident: ${JSON.stringify(data)}`));
    });
  });
}

/** Opens a raw TCP connection that never speaks; resolves when the server closes it. */
export function silentConnection(port: number): Promise<void> {
  return new Promise((resolve) => {
    const socket = tcpConnect(port, "127.0.0.1");
    // Read (and drop) what the server sends, or the stream stays paused and never closes.
    socket.resume();
    socket.on("error", () => undefined);
    socket.on("close", () => {
      resolve();
    });
  });
}

/** Whether a raw TCP connection is closed by the server without sending anything. */
export function refusedEarly(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = tcpConnect(port, "127.0.0.1");
    let got = false;
    socket.on("data", () => {
      got = true;
      socket.destroy();
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      resolve(!got);
    });
  });
}
