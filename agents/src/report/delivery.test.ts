import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { listEvents } from "../db/events.js";
import { buildFixtureNight, FIXTURE_NIGHT, MIN, T0 } from "../testing/report-fixture.js";
import { cleanTempDirs, testDb } from "../testing/support.js";
import {
  deliverOnce,
  DISCORD_LIMIT,
  DiscordChannel,
  discordMessage,
  EmailStubChannel,
  type DeliveryChannel,
  type RenderedReport,
} from "./delivery.js";
import { nightWindow } from "./night.js";
import { readNightRecords } from "./records.js";
import { buildNightSummary } from "./summary.js";

const servers: Server[] = [];
afterEach(async () => {
  cleanTempDirs();
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

function report(): { db: ReturnType<typeof testDb>["db"]; report: RenderedReport } {
  const { db } = testDb();
  buildFixtureNight(db);
  const summary = buildNightSummary(
    readNightRecords(db, nightWindow(FIXTURE_NIGHT)),
    undefined,
    T0 + 300 * MIN,
  );
  return {
    db,
    report: {
      nightId: FIXTURE_NIGHT,
      headline: "A busy night.",
      markdown: "# report",
      summary,
      reportPath: `runs/${FIXTURE_NIGHT}/morning-report.md`,
      sha256: "abc",
    },
  };
}

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    req.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    req.on("end", () => {
      resolve(text);
    });
  });
}

/** A fake Discord webhook that answers with the given statuses in turn. */
async function fakeDiscord(statuses: number[], delayMs = 0) {
  const received: string[] = [];
  const server = createServer((req, res) => {
    void body(req).then((text) => {
      received.push(text);
      const status = statuses.shift() ?? 204;
      setTimeout(() => res.writeHead(status).end(), delayMs);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}/api/webhooks/1/secret-token`, received };
}

describe("DiscordChannel", () => {
  it("posts a short message with no mentions and a link to the file", async () => {
    const fake = await fakeDiscord([204]);
    const detail = await new DiscordChannel(fake.url, { retryDelayMs: 1 }).send(report().report);
    expect(detail).toBe(`posted to ${new URL(fake.url).host}/… (HTTP 204)`);
    expect(detail).not.toContain("secret-token");
    const sent = JSON.parse(fake.received[0] ?? "{}") as {
      content: string;
      allowed_mentions: unknown;
    };
    expect(sent.allowed_mentions).toEqual({ parse: [] });
    expect(sent.content.length).toBeLessThan(DISCORD_LIMIT);
    expect(sent.content).toContain(`Full report: \`runs/${FIXTURE_NIGHT}/morning-report.md\``);
    expect(sent.content).toContain("What went wrong (3)");
  });

  it("retries after a 500 and a 429", async () => {
    const fake = await fakeDiscord([500, 429, 204]);
    await new DiscordChannel(fake.url, { retryDelayMs: 1 }).send(report().report);
    expect(fake.received).toHaveLength(3);
  });

  it("gives up without retrying on a 400, and never shows the token", async () => {
    const fake = await fakeDiscord([400]);
    const send = new DiscordChannel(fake.url, { retryDelayMs: 1 }).send(report().report);
    await expect(send).rejects.toThrow(/HTTP 400/);
    await expect(send).rejects.not.toThrow(/secret-token/);
    expect(fake.received).toHaveLength(1);
  });

  it("times out a hanging webhook", async () => {
    const fake = await fakeDiscord([204, 204], 500);
    const send = new DiscordChannel(fake.url, { timeoutMs: 50, retries: 1, retryDelayMs: 1 }).send(
      report().report,
    );
    await expect(send).rejects.toThrow(/TimeoutError|AbortError/);
  });

  it("keeps messages under the limit", () => {
    const r = report().report;
    const long = { ...r, headline: "x".repeat(5000) };
    const message = discordMessage(long);
    expect(message.length).toBeLessThanOrEqual(DISCORD_LIMIT);
    expect(message.endsWith(`morning-report.md\``)).toBe(true);
  });
});

describe("deliverOnce", () => {
  const counting = (fail = false): DeliveryChannel & { sends: number } => ({
    name: "test",
    sends: 0,
    send() {
      this.sends += 1;
      return fail ? Promise.reject(new Error("down from 192.0.2.7")) : Promise.resolve("ok");
    },
  });

  it("sends once per night and skips a re-run", async () => {
    const { db, report: r } = report();
    const channel = counting();
    expect((await deliverOnce(db, channel, r, () => T0)).status).toBe("sent");
    expect((await deliverOnce(db, channel, r, () => T0)).status).toBe("already_sent");
    expect(channel.sends).toBe(1);
  });

  it("records a failure and tries again on the next run", async () => {
    const { db, report: r } = report();
    const failed = await deliverOnce(db, counting(true), r, () => T0);
    expect(failed).toEqual({ channel: "test", status: "failed", detail: "down from 192.0.2.x" });
    expect((await deliverOnce(db, counting(), r, () => T0)).status).toBe("sent");
    // Both outcomes as the dashboard reads them: one kind, `ok` tells them apart.
    expect(listEvents(db, { type: "report_delivered" }).map((e) => e.data.ok)).toEqual([
      false,
      true,
    ]);
    expect(listEvents(db, { type: "report_delivery_starting" })).toHaveLength(2);
  });

  it("does not resend after a crash in the middle of a send", async () => {
    const { db, report: r } = report();
    db.prepare(
      "INSERT INTO report_deliveries (night_id, channel, status, detail, report_sha256, attempts, created_at, updated_at) VALUES (?, 'test', 'starting', '', 'abc', 1, 'n', 'n')",
    ).run(FIXTURE_NIGHT);
    const channel = counting();
    expect((await deliverOnce(db, channel, r, () => T0)).status).toBe("uncertain");
    expect(channel.sends).toBe(0);
  });

  it("the email stub never pretends to send", async () => {
    const { db, report: r } = report();
    const outcome = await deliverOnce(db, new EmailStubChannel("owner@example.com"), r, () => T0);
    expect(outcome.status).toBe("failed");
    expect(outcome.detail).toContain("stub");
    expect(outcome.detail).not.toContain("owner@");
  });
});
