import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readReportConfig } from "./config.js";
import { expandHome, MAX_RECIPIENTS, readEmailConfig } from "./email-config.js";
import { EmailNotConfiguredChannel, GraphMailChannel } from "./delivery.js";
import { emailChannel } from "./trigger.js";

const TENANT = "11111111-2222-3333-4444-555555555555";
const CLIENT = "66666666-7777-8888-9999-000000000000";

const app = {
  NW_REPORT_EMAIL_TO: "a@example.com",
  NW_REPORT_EMAIL_FROM: "night-watch@example.com",
  NW_GRAPH_TENANT_ID: TENANT,
  NW_GRAPH_CLIENT_ID: CLIENT,
  NW_GRAPH_CLIENT_SECRET: "s3cret",
};

describe("email settings", () => {
  it("is off without NW_REPORT_EMAIL_TO", () => {
    expect(readEmailConfig({})).toBeUndefined();
    expect(readReportConfig({ NW_GRAPH_CLIENT_ID: CLIENT, NW_REPORT_EMAIL_TO: " " }).email).toBe(
      undefined,
    );
  });

  it("reads app-only settings, with several recipients", () => {
    const config = readEmailConfig({
      ...app,
      NW_REPORT_EMAIL_TO: " a@example.com, b@example.org ,,a@example.com",
    });
    expect(config).toMatchObject({
      to: ["a@example.com", "b@example.org"],
      from: "night-watch@example.com",
      mode: "app",
      tenantId: TENANT,
      clientId: CLIENT,
      clientSecret: "s3cret",
      tokenFile: join(homedir(), ".night-watch", "graph-token.json"),
      missing: [],
    });
    expect(readEmailConfig({ ...app, NW_GRAPH_MODE: "app-only" })?.mode).toBe("app");
  });

  it("names what app-only still needs, so the channel is skipped", () => {
    const config = readEmailConfig({ NW_REPORT_EMAIL_TO: "a@example.com" });
    expect(config?.missing).toEqual([
      "NW_GRAPH_TENANT_ID",
      "NW_GRAPH_CLIENT_ID",
      "NW_GRAPH_CLIENT_SECRET",
      "NW_REPORT_EMAIL_FROM",
    ]);
    if (config === undefined) throw new Error("no config");
    expect(emailChannel(config)).toBeInstanceOf(EmailNotConfiguredChannel);
    const full = readEmailConfig(app);
    if (full === undefined) throw new Error("no config");
    expect(emailChannel(full)).toBeInstanceOf(GraphMailChannel);
  });

  it("reads delegated settings: consumers by default, no secret kept", () => {
    const config = readEmailConfig({
      NW_REPORT_EMAIL_TO: "a@example.com",
      NW_GRAPH_MODE: "delegated",
      NW_GRAPH_CLIENT_ID: CLIENT,
      NW_GRAPH_CLIENT_SECRET: "ignored",
      NW_GRAPH_TOKEN_FILE: "~/nw/token.json",
    });
    expect(config).toMatchObject({
      mode: "delegated",
      tenantId: "consumers",
      clientSecret: undefined,
      tokenFile: join(homedir(), "nw", "token.json"),
      missing: [],
    });
    expect(
      readEmailConfig({ NW_REPORT_EMAIL_TO: "a@example.com", NW_GRAPH_MODE: "delegated" })?.missing,
    ).toEqual(["NW_GRAPH_CLIENT_ID"]);
    expect(
      readEmailConfig({
        NW_REPORT_EMAIL_TO: "a@example.com",
        NW_GRAPH_MODE: "delegated",
        NW_GRAPH_TENANT_ID: "organizations",
      })?.tenantId,
    ).toBe("organizations");
  });

  it("refuses values that are set but wrong", () => {
    const bad: Record<string, string>[] = [
      { NW_REPORT_EMAIL_TO: "not-an-address" },
      { NW_REPORT_EMAIL_TO: "a@example.com, nope" },
      { NW_REPORT_EMAIL_TO: ", ," },
      {
        NW_REPORT_EMAIL_TO: Array.from(
          { length: MAX_RECIPIENTS + 1 },
          (_, i) => `u${String(i)}@example.com`,
        ).join(","),
      },
      { ...app, NW_REPORT_EMAIL_FROM: "mailbox" },
      { ...app, NW_GRAPH_TENANT_ID: "contoso.onmicrosoft.com" },
      { ...app, NW_GRAPH_CLIENT_ID: "123" },
      { ...app, NW_GRAPH_MODE: "magic" },
    ];
    for (const env of bad) expect(() => readEmailConfig(env)).toThrow();
    expect(() => readEmailConfig({ ...app, NW_GRAPH_TENANT_ID: "consumers" })).toThrow(
      /only with NW_GRAPH_MODE=delegated/,
    );
    expect(() => readReportConfig({ NW_REPORT_EMAIL_TO: "nope" })).toThrow();
  });

  it("expands ~ and relative token paths", () => {
    expect(expandHome("~", "/home/u")).toBe("/home/u");
    expect(expandHome("~/a/b.json", "/home/u")).toBe(join("/home/u", "a", "b.json"));
    expect(expandHome("/abs/t.json", "/home/u")).toBe("/abs/t.json");
    expect(expandHome("rel/t.json", "/home/u")).toBe(resolve("rel/t.json"));
  });
});
