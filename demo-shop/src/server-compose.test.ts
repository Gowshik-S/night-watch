import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const read = (name: string) => readFileSync(join(ROOT, name), "utf8");
const CADDY_IP = "172.30.80.10";

/** Lines without comments or blank lines. */
const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter(Boolean);

describe("Caddyfile", () => {
  const caddyfile = lines(read("caddy/Caddyfile"));
  const text = caddyfile.join("\n");

  it("has balanced braces and one site, named by NW_PUBLIC_HOST", () => {
    expect(text.split("{").length).toBe(text.split("}").length);
    const sites = caddyfile.filter((line) => line.startsWith("{$NW_PUBLIC_HOST"));
    expect(sites).toEqual(["{$NW_PUBLIC_HOST:shop.gowshik.in} {"]);
  });

  it("serves HTTPS with HSTS, security headers, gzip, a body limit and JSON access logs", () => {
    for (const expected of [
      "admin off",
      "encode gzip",
      "max_size 6MB",
      'Strict-Transport-Security "max-age=31536000"',
      'X-Content-Type-Options "nosniff"',
      'X-Frame-Options "DENY"',
      "-Server",
      "output file /var/log/caddy/access.log {",
      "format json",
    ])
      expect(caddyfile, expected).toContain(expected);
    // No plain-HTTP site that would skip the automatic redirect to HTTPS.
    expect(text).not.toMatch(/http:\/\/|auto_https off/);
  });

  it("proxies only to the public shop, never the limits API, and drops client identity headers", () => {
    expect(caddyfile.filter((line) => line.startsWith("reverse_proxy"))).toEqual([
      "reverse_proxy demo-shop-public:3000 {",
    ]);
    expect(text).not.toMatch(/3100|demo-shop-internal|trusted_proxies/);
    expect(caddyfile).toContain("header_up X-Forwarded-For {remote_host}");
    expect(caddyfile).toContain("header_up -X-Visitor-Id");
    expect(caddyfile).toContain("header_up -X-Address-Group");
  });
});

describe("docker-compose.server.yml", () => {
  const server = read("docker-compose.server.yml");

  it("pins caddy to a 2.x release and trusts only its fixed address", () => {
    expect(server).toMatch(/^ {4}image: caddy:2\.\d+\.\d+(-alpine)?$/m);
    expect(server).toContain(`ipv4_address: ${CADDY_IP}`);
    expect(server).toContain(`NW_TRUSTED_PROXIES: "127.0.0.1,::1,${CADDY_IP}"`);
    expect(server).toContain('NW_PUBLIC_MODE: "true"');
    expect(server).not.toMatch(/^\s+(control|trap):/m);
  });

  it("keeps the base compose file on 127.0.0.1 only", () => {
    const ports = lines(read("docker-compose.yml")).filter((line) => /^- "\d|^- "127/.test(line));
    expect(ports.length).toBeGreaterThan(0);
    for (const port of ports) expect(port).toMatch(/^- "127\.0\.0\.1:/);
  });
});

function hasDockerCompose(): boolean {
  try {
    execFileSync("docker", ["compose", "version"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

interface ComposePort {
  readonly host_ip?: string;
  readonly published?: string;
  readonly target: number;
}
interface ComposeService {
  readonly ports?: readonly ComposePort[];
  readonly networks?: Readonly<Record<string, { ipv4_address?: string } | null>>;
  readonly environment?: Readonly<Record<string, string>>;
}
interface ComposeConfig {
  readonly services: Readonly<Record<string, ComposeService>>;
}

function composeConfig(
  files: readonly string[],
  extraEnv: Readonly<Record<string, string>> = {},
): ComposeConfig {
  const args = ["compose", ...files.flatMap((file) => ["-f", file]), "config", "--format", "json"];
  const env: NodeJS.ProcessEnv = { ...process.env, NW_PUBLIC_HOST: "", NW_INTERNAL_TOKEN: "" };
  delete env.NW_SSH_PUBLIC_BIND;
  Object.assign(env, extraEnv);
  const out = execFileSync("docker", args, { cwd: ROOT, env, timeout: 30_000, encoding: "utf8" });
  return JSON.parse(out) as ComposeConfig;
}

function published(config: ComposeConfig): [string, string][] {
  return Object.entries(config.services).flatMap(([name, service]) =>
    (service.ports ?? []).map((port): [string, string] => [name, port.host_ip ?? "0.0.0.0"]),
  );
}

describe.skipIf(!hasDockerCompose())("docker compose config", () => {
  it("is valid without the server override and publishes on 127.0.0.1 only", () => {
    const base = composeConfig(["docker-compose.yml"]);
    expect(base.services.caddy).toBeUndefined();
    for (const [name, ip] of published(base)) expect(ip, name).toBe("127.0.0.1");
  });

  it("is valid with the server override: only caddy and the ssh decoy's port 22 on 0.0.0.0", () => {
    const config = composeConfig(["docker-compose.yml", "docker-compose.server.yml"]);
    const caddy = config.services.caddy;
    expect(caddy?.ports?.map((port) => [port.host_ip, port.target])).toEqual([
      ["0.0.0.0", 80],
      ["0.0.0.0", 443],
      ["0.0.0.0", 443],
    ]);
    expect(Object.keys(caddy?.networks ?? {})).toEqual(["shop"]);
    expect(caddy?.networks?.shop?.ipv4_address).toBe(CADDY_IP);
    expect(caddy?.environment?.NW_PUBLIC_HOST).toBe("shop.gowshik.in");
    const sshTrap = config.services["ssh-trap"];
    expect(sshTrap?.ports?.map((port) => [port.host_ip, port.published, port.target])).toEqual([
      ["0.0.0.0", "22", 2222],
    ]);
    expect(sshTrap?.environment?.NW_PUBLIC_MODE).toBe("true");
    for (const [name, ip] of published(config).filter(
      ([name]) => name !== "caddy" && name !== "ssh-trap",
    ))
      expect(ip, name).toBe("127.0.0.1");
    expect(config.services["demo-shop"]?.environment?.NW_PUBLIC_MODE).toBe("true");
  });

  it("publishes the decoy's port 22 on NW_SSH_PUBLIC_BIND when it is set", () => {
    const bind = "192.0.2.10"; // NOSONAR typescript:S1313 documentation address (RFC 5737)
    const config = composeConfig(["docker-compose.yml", "docker-compose.server.yml"], {
      NW_SSH_PUBLIC_BIND: bind,
    });
    expect(
      config.services["ssh-trap"]?.ports?.map((port) => [
        port.host_ip,
        port.published,
        port.target,
      ]),
    ).toEqual([[bind, "22", 2222]]);
    // Caddy keeps 0.0.0.0.
    expect(config.services.caddy?.ports?.map((port) => port.host_ip)).toEqual([
      "0.0.0.0",
      "0.0.0.0",
      "0.0.0.0",
    ]);
  });

  it("stays valid with the night override, in the server script's order", () => {
    const files = ["docker-compose.yml", "docker-compose.server.yml", "docker-compose.night.yml"];
    const script = read("scripts/server-night.sh");
    expect(script).toContain(
      `COMPOSE=(docker compose ${files.map((file) => `-f ${file}`).join(" ")})`,
    );
    // The script prints the bind address port 22 is published on.
    expect(script).toContain("${NW_SSH_PUBLIC_BIND:-0.0.0.0}:22");
    const config = composeConfig(files);
    // Port 22 for the decoy, and its control API on loopback for the host agents.
    expect(
      config.services["ssh-trap"]?.ports?.map((port) => [
        port.host_ip,
        port.published,
        port.target,
      ]),
    ).toEqual([
      ["0.0.0.0", "22", 2222],
      ["127.0.0.1", "3200", 3200],
    ]);
    for (const [name, ip] of published(config).filter(
      ([name]) => name !== "caddy" && name !== "ssh-trap",
    ))
      expect(ip, name).toBe("127.0.0.1");
  });
});
