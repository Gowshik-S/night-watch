import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (name: string) =>
  readFileSync(join(import.meta.dirname, "..", "..", name), "utf8")
    .split("\n")
    .map((line) => line.replace(/#.*$/, "").trimEnd())
    .filter((line) => line.trim() !== "");

/** The lines of one service block (`  name:` up to the next line indented two spaces or less). */
function serviceBlock(lines: string[], name: string): string[] {
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) throw new Error(`service ${name} not found`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {0,2}\S/.test(line));
  return rest.slice(0, end < 0 ? undefined : end);
}

/** The lines nested under `key:` at `indent` spaces inside a block. */
function nested(block: string[], key: string, indent: number): string[] {
  const start = block.indexOf(`${" ".repeat(indent)}${key}:`);
  if (start < 0) return [];
  const rest = block.slice(start + 1);
  const end = rest.findIndex((line) => new RegExp(`^ {0,${String(indent)}}\\S`).test(line));
  return rest.slice(0, end < 0 ? undefined : end).map((line) => line.trim());
}

describe("docker compose: the trap can't reach the shop", () => {
  const compose = read("docker-compose.yml");
  const shop = serviceBlock(compose, "demo-shop");
  const networks = shop.slice(shop.indexOf("    networks:") + 1);

  it("listens only on the shop's `shop` network address, never on every interface", () => {
    expect(shop).toContain("      HOST: demo-shop-public");
    expect(shop.join("\n")).not.toContain("0.0.0.0");
    // The alias the listener binds to exists only on the shop network.
    expect(nested(networks, "shop", 6)).toEqual(["aliases:", "- demo-shop-public"]);
    expect(networks).toContain("      trap: {}");
    expect(nested(networks, "control", 6)).not.toContain("- demo-shop-public");
    // The healthcheck reaches the shop where it listens.
    expect(shop.join("\n")).toContain("http://demo-shop-public:3000/health");
  });

  it("keeps the trap on its internal network only", () => {
    expect(nested(serviceBlock(compose, "trap"), "networks", 4)).toEqual(["- trap"]);
    const topNetworks = compose.slice(compose.indexOf("networks:"));
    expect(nested(topNetworks, "trap", 2)).toEqual(["internal: true"]);
    expect(serviceBlock(compose, "agents")).toContain(
      "      DEMO_SHOP_URL: http://demo-shop-public:3000",
    );
  });

  it("never binds the limits API to every interface in the night override", () => {
    const night = serviceBlock(read("docker-compose.night.yml"), "demo-shop");
    expect(night).toContain("      NW_INTERNAL_HOST: demo-shop-public");
    expect(night.join("\n")).not.toContain("0.0.0.0");
  });
});
