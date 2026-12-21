import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (name: string): string =>
  readFileSync(join(import.meta.dirname, "..", "..", name), "utf8");

/** The lines of one service block (`  name:` up to the next top-level-indented line), comments dropped. */
function serviceBlock(text: string, name: string): string[] {
  const lines = text.split("\n");
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) throw new Error(`service ${name} not found`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {0,2}\S/.test(line));
  return rest
    .slice(0, end < 0 ? undefined : end)
    .map((line) => line.replace(/#.*$/, "").trimEnd())
    .filter((line) => line.trim() !== "");
}

/** The entries under `    key:` inside a block. */
function entries(block: string[], key: string): string[] {
  const start = block.findIndex((line) => line.startsWith(`    ${key}:`));
  if (start < 0) return [];
  const rest = block.slice(start + 1);
  const end = rest.findIndex((line) => /^ {4}\S/.test(line));
  return rest.slice(0, end < 0 ? undefined : end).map((line) => line.trim().replace(/^- /, ""));
}

describe("docker compose: the ssh-trap", () => {
  const compose = read("docker-compose.yml");
  const sshTrap = serviceBlock(compose, "ssh-trap");
  const text = sshTrap.join("\n");

  it("runs locked down, with capped memory", () => {
    expect(sshTrap[0]?.trim()).toBe("<<: *locked-down");
    expect(text).toMatch(/mem_limit: 256m/);
  });

  it("publishes only the decoy, on loopback by default, never the control API", () => {
    expect(entries(sshTrap, "ports")).toEqual(['"127.0.0.1:${NW_SSH_TRAP_HOST_PORT:-2222}:2222"']);
    expect(text).toMatch(/NW_SSH_TRAP_CONTROL_HOST: ssh-trap-internal/);
    expect(text).toMatch(/NW_SSH_TRAP_HOST: ssh-trap-public/);
    expect(text).not.toMatch(/3200:/);
  });

  it("joins only its own network and the control network", () => {
    expect(entries(sshTrap, "networks")).toEqual([
      "ssh:",
      "aliases:",
      "ssh-trap-public",
      "control:",
      "aliases:",
      "ssh-trap-internal",
    ]);
    expect(compose).toMatch(/ {2}control:\n {4}internal: true/);
    // Only the ssh-trap is on the ssh network.
    for (const other of ["demo-shop", "trap", "agents", "dashboard"])
      expect(entries(serviceBlock(compose, other), "networks").join(" ")).not.toMatch(/\bssh\b/);
  });

  it("holds only its keys, state and log; the agents read the log read-only", () => {
    expect(entries(sshTrap, "volumes")).toEqual([
      "ssh-trap-data:/var/lib/night-watch-ssh",
      "ssh-trap-logs:/var/log/night-watch-ssh",
    ]);
    expect(text).not.toMatch(/env_file|ANTHROPIC|night-watch\.db/);
    expect(entries(serviceBlock(compose, "agents"), "volumes")).toContain(
      "ssh-trap-logs:/var/log/night-watch-ssh:ro",
    );
  });

  it("goes on port 22 only with the server override", () => {
    const server = serviceBlock(read("docker-compose.server.yml"), "ssh-trap");
    expect(entries(server, "ports")).toEqual(['"${NW_SSH_PUBLIC_BIND:-0.0.0.0}:22:2222"']);
    expect(server.join("\n")).toMatch(/ports: !override/);
    expect(server.join("\n")).toMatch(/NW_SSH_ALLOWLIST: .*100\.64\.0\.0\/10.*192\.168\.0\.0\/16/);
    // With private ranges allowlisted, public mode makes the decoy warn about private addresses.
    expect(server).toContain('      NW_PUBLIC_MODE: "true"');
  });

  it("gives the host agents its log and a loopback-only control port in night runs", () => {
    const night = serviceBlock(read("docker-compose.night.yml"), "ssh-trap");
    expect(entries(night, "ports")).toEqual([
      '"127.0.0.1:${NW_SSH_TRAP_CONTROL_HOST_PORT:-3200}:3200"',
    ]);
    expect(entries(night, "volumes")).toEqual([
      "./runs/night/ssh-trap-logs:/var/log/night-watch-ssh",
    ]);
    expect(night.join("\n")).toMatch(/NW_SSH_TRAP_CONTROL_HOST: ssh-trap-public/);
    expect(night.join("\n")).toMatch(/ssh-trap-public:3200\/health/);
  });
});
