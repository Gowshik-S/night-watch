import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const compose = readFileSync(join(import.meta.dirname, "..", "..", "docker-compose.yml"), "utf8");

/** The lines of one top-level-indented service block (`  name:` up to the next service). */
function serviceBlock(name: string): string[] {
  const lines = compose.split("\n");
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) throw new Error(`service ${name} not found`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}\S/.test(line) || /^\S/.test(line));
  return rest
    .slice(0, end < 0 ? undefined : end)
    .map((line) => line.replace(/#.*$/, ""))
    .filter((line) => line.trim() !== "");
}

/** The entries of a list or map key inside a block (`    key:` followed by deeper lines). */
function entries(block: string[], key: string): string[] {
  const start = block.indexOf(`    ${key}:`);
  if (start < 0) return [];
  const rest = block.slice(start + 1);
  const end = rest.findIndex((line) => /^ {4}\S/.test(line));
  return rest.slice(0, end < 0 ? undefined : end).map((line) => line.trim().replace(/^- /, ""));
}

describe("docker compose: the trap is locked down", () => {
  const trap = serviceBlock("trap");

  it("is only on the trap network, never the control or shop network", () => {
    expect(entries(trap, "networks")).toEqual(["trap"]);
    expect(entries(serviceBlock("demo-shop"), "networks")).toContain("trap: {}");
  });

  it("has only its own log volume: no data, no request logs, no secrets", () => {
    expect(entries(trap, "volumes")).toEqual(["trap-logs:/var/log/night-watch-trap"]);
    expect(trap.join("\n")).not.toMatch(/env_file|NW_INTERNAL_TOKEN|ANTHROPIC|data:|ports:/);
    // The agents read the trap log, read-only.
    expect(entries(serviceBlock("agents"), "volumes")).toContain(
      "trap-logs:/var/log/night-watch-trap:ro",
    );
  });

  it("runs read-only with the shared lockdown and capped memory", () => {
    expect(trap[0]?.trim()).toBe("<<: *locked-down");
    expect(compose).toMatch(/x-locked-down: &locked-down\n {2}read_only: true/);
    expect(trap.join("\n")).toMatch(/mem_limit: 256m/);
    expect(compose).toMatch(/ {2}trap:\n {4}internal: true/);
  });
});
