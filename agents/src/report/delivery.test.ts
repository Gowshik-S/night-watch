import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { listEvents } from "../db/events.js";
import {
  buildFixtureNight,
  FIXTURE_NIGHT,
  FIXTURE_RULES,
  MIN,
  T0,
} from "../testing/report-fixture.js";
import { cleanTempDirs, testDb } from "../testing/support.js";
import {
  DeliveryInterrupted,
  deliverOnce,
  deliveryRow,
  DISCORD_LIMIT,
  DiscordChannel,
  discordMessage,
  EmailNotConfiguredChannel,
  FAILED_RETRY_MS,
  MAX_ATTEMPTS,
  needsDelivery,
  UNCERTAIN_RETRY_MS,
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
    readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)),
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

const HOOK = "https://discord.com/api/webhooks/1/secret-token";

/**
 * A fake Discord webhook that answers with the given statuses (and headers) in turn. The channel
 * keeps the real Discord URL; its fetch is pointed at this server.
 */
async function fakeDiscord(statuses: (number | [number, Record<string, string>])[], delayMs = 0) {
  const received: string[] = [];
  const server = createServer((req, res) => {
    void body(req).then((text) => {
      received.push(text);
      const next = statuses.shift() ?? 204;
      const [status, headers] = Array.isArray(next) ? next : [next, {}];
      setTimeout(() => res.writeHead(status, headers).end(), delayMs);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const local = `http://127.0.0.1:${String(port)}/api/webhooks/1/secret-token`;
  const seen: RequestInit[] = [];
  const fetchLocal = (_url: string, init: RequestInit) => {
    seen.push(init);
    return fetch(local, init);
  };
  return { url: HOOK, received, fetch: fetchLocal, seen, local };
}

describe("DiscordChannel", () => {
  it("posts a short message with no mentions and a link to the file", async () => {
    const fake = await fakeDiscord([204]);
    const detail = await new DiscordChannel(fake.url, { retryDelayMs: 1, fetch: fake.fetch }).send(
      report().report,
    );
    expect(detail).toBe("posted to discord.com/… (HTTP 204)");
    expect(fake.seen[0]?.redirect).toBe("error");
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
    await new DiscordChannel(fake.url, { retryDelayMs: 1, fetch: fake.fetch }).send(
      report().report,
    );
    expect(fake.received).toHaveLength(3);
  });

  it("waits as long as a 429's Retry-After asks", async () => {
    const fake = await fakeDiscord([[429, { "retry-after": "0.2" }], 204]);
    const started = Date.now();
    await new DiscordChannel(fake.url, { retryDelayMs: 1, fetch: fake.fetch }).send(
      report().report,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(fake.received).toHaveLength(2);
  });

  it("gives up for now when Retry-After is longer than it may wait", async () => {
    const fake = await fakeDiscord([[429, { "retry-after": "60" }]]);
    const send = new DiscordChannel(fake.url, { retryDelayMs: 1, fetch: fake.fetch }).send(
      report().report,
    );
    await expect(send).rejects.toThrow(/asked to wait 60 s/);
    expect(fake.received).toHaveLength(1);
  });

  it("refuses a webhook that isn't Discord's", () => {
    expect(() => new DiscordChannel("https://evil.example/api/webhooks/1/t")).toThrow(
      /not a Discord host/,
    );
    expect(() => new DiscordChannel("http://discord.com/api/webhooks/1/t")).toThrow(/https/);
  });

  it("follows no redirects", async () => {
    const fake = await fakeDiscord([[302, { location: "https://evil.example/" }]]);
    const send = new DiscordChannel(fake.url, {
      retryDelayMs: 1,
      retries: 0,
      fetch: fake.fetch,
    }).send(report().report);
    await expect(send).rejects.toThrow(/TypeError|HTTP 302/);
  });

  it("stops cleanly on shutdown: mid-request it is in flight, between tries it is not", async () => {
    const hanging = await fakeDiscord([204], 1_500);
    const stop = new AbortController();
    const inFlight = new DiscordChannel(hanging.url, { fetch: hanging.fetch }).send(
      report().report,
      stop.signal,
    );
    setTimeout(() => {
      stop.abort();
    }, 50);
    await expect(inFlight).rejects.toMatchObject({ name: "DeliveryInterrupted", inFlight: true });

    const failing = await fakeDiscord([500, 500]);
    const between = new AbortController();
    const waiting = new DiscordChannel(failing.url, {
      retryDelayMs: 5_000,
      fetch: failing.fetch,
    }).send(report().report, between.signal);
    setTimeout(() => {
      between.abort();
    }, 100);
    await expect(waiting).rejects.toMatchObject({ name: "DeliveryInterrupted", inFlight: false });
    const already = new AbortController();
    already.abort();
    await expect(
      new DiscordChannel(failing.url, { fetch: failing.fetch }).send(
        report().report,
        already.signal,
      ),
    ).rejects.toBeInstanceOf(DeliveryInterrupted);
  });

  it("gives up without retrying on a 400, and never shows the token", async () => {
    const fake = await fakeDiscord([400]);
    const send = new DiscordChannel(fake.url, { retryDelayMs: 1, fetch: fake.fetch }).send(
      report().report,
    );
    await expect(send).rejects.toThrow(/HTTP 400/);
    await expect(send).rejects.not.toThrow(/secret-token/);
    expect(fake.received).toHaveLength(1);
  });

  it("times out a hanging webhook", async () => {
    const fake = await fakeDiscord([204, 204], 500);
    const send = new DiscordChannel(fake.url, {
      timeoutMs: 50,
      retries: 1,
      retryDelayMs: 1,
      fetch: fake.fetch,
    }).send(report().report);
    await expect(send).rejects.toThrow(/TimeoutError|AbortError/);
  });

  it("keeps messages under the limit", () => {
    const r = report().report;
    const long = { ...r, headline: "x".repeat(5000) };
    const message = discordMessage(long);
    expect(message.length).toBeLessThanOrEqual(DISCORD_LIMIT);
    expect(message.endsWith(`morning-report.md\``)).toBe(true);
  });

  it("sanitises the headline and labels the time zone", () => {
    const r = report().report;
    const message = discordMessage({
      ...r,
      headline: "Hi\n@everyone [click](https://evil.example) https://evil.example/x **bold**",
    });
    const first = message.split("\n")[0] ?? "";
    expect(first).toContain("(times in UTC)");
    expect(first).toContain("Hi @everyone click (link removed) bold");
    expect(message).not.toContain("evil.example");
    expect(discordMessage({ ...r, resend: true })).toContain("may be a duplicate");
    // Discord's markdown is looser than GitHub's: names keep their underscores, escaped.
    const named = discordMessage({ ...r, headline: "set ANTHROPIC_API_KEY or _not_" });
    expect(named.split("\n")[0]).toContain(String.raw`set ANTHROPIC\_API\_KEY or not`);
  });

  it("lists needs-you items with GitHub links only", () => {
    const r = report().report;
    const needs = [
      {
        kind: "pull_request" as const,
        incident_id: 4,
        text: "Approve it.",
        link: "https://github.com/o/r/pull/7",
      },
      {
        kind: "pull_request" as const,
        incident_id: 5,
        text: "Not this.",
        link: "https://evil.example/pull/1",
      },
    ];
    const message = discordMessage({ ...r, summary: { ...r.summary, needs_you: needs } });
    expect(message).toContain("**Needs you (2):**");
    expect(message).toContain("- Approve it. <https://github.com/o/r/pull/7>");
    expect(message).toContain("- Not this.\n");
    expect(message).not.toContain("evil.example");
    const clean = { ...r.summary, mistakes: { basis: "self" as const, items: [] } };
    expect(discordMessage({ ...r, summary: clean })).toContain("nothing I can find");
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

  it("sends an uncertain delivery again after the timeout, marked as a possible duplicate", async () => {
    const { db, report: r } = report();
    const sent: RenderedReport[] = [];
    const channel: DeliveryChannel = {
      name: "test",
      send(report) {
        sent.push(report);
        return Promise.resolve("ok");
      },
    };
    db.prepare(
      "INSERT INTO report_deliveries (night_id, channel, status, detail, report_sha256, attempts, created_at, updated_at) VALUES (?, 'test', 'starting', '', 'abc', 1, ?, ?)",
    ).run(FIXTURE_NIGHT, new Date(T0).toISOString(), new Date(T0).toISOString());
    const early = await deliverOnce(db, channel, r, () => T0 + UNCERTAIN_RETRY_MS - 1);
    expect(early.status).toBe("uncertain");
    expect(early.detail).toContain("delivery uncertain");
    expect(needsDelivery(db, FIXTURE_NIGHT, channel, T0 + UNCERTAIN_RETRY_MS - 1)).toBe(false);
    expect(needsDelivery(db, FIXTURE_NIGHT, channel, T0 + UNCERTAIN_RETRY_MS)).toBe(true);
    expect((await deliverOnce(db, channel, r, () => T0 + UNCERTAIN_RETRY_MS)).status).toBe("sent");
    expect(sent[0]?.resend).toBe(true);
    expect(listEvents(db, { type: "report_delivery_starting" })[0]?.data).toMatchObject({
      resend: true,
    });
  });

  it("keeps a send stopped mid-request uncertain, and one stopped between tries failed", async () => {
    const { db, report: r } = report();
    const stopped = (inFlight: boolean): DeliveryChannel => ({
      name: inFlight ? "mid" : "between",
      send: () => Promise.reject(new DeliveryInterrupted(inFlight)),
    });
    expect((await deliverOnce(db, stopped(true), r, () => T0)).status).toBe("uncertain");
    expect(deliveryRow(db, FIXTURE_NIGHT, "mid")?.status).toBe("starting");
    expect((await deliverOnce(db, stopped(false), r, () => T0)).status).toBe("failed");
    expect(deliveryRow(db, FIXTURE_NIGHT, "between")?.status).toBe("failed");
  });

  it("retries a failed delivery after a pause, up to a limit", async () => {
    const { db, report: r } = report();
    const failing = counting(true);
    expect(needsDelivery(db, FIXTURE_NIGHT, failing, T0)).toBe(true);
    await deliverOnce(db, failing, r, () => T0);
    expect(needsDelivery(db, FIXTURE_NIGHT, failing, T0 + FAILED_RETRY_MS - 1)).toBe(false);
    expect(needsDelivery(db, FIXTURE_NIGHT, failing, T0 + FAILED_RETRY_MS)).toBe(true);
    for (let i = 1; i < MAX_ATTEMPTS; i += 1) await deliverOnce(db, failing, r, () => T0);
    expect(needsDelivery(db, FIXTURE_NIGHT, failing, T0 + 10 * FAILED_RETRY_MS)).toBe(false);
    await deliverOnce(db, counting(), r, () => T0);
    expect(needsDelivery(db, FIXTURE_NIGHT, failing, T0 + 10 * FAILED_RETRY_MS)).toBe(false);
  });

  it("skips email while Graph isn't configured: not a failure", async () => {
    const { db, report: r } = report();
    const email = new EmailNotConfiguredChannel(["owner@example.com"], ["NW_GRAPH_CLIENT_ID"]);
    const outcome = await deliverOnce(db, email, r, () => T0);
    expect(outcome.status).toBe("skipped");
    expect(outcome.detail).toContain("not configured (set NW_GRAPH_CLIENT_ID)");
    expect(outcome.detail).toContain("o…@example.com");
    expect(outcome.detail).not.toContain("owner@");
    expect(deliveryRow(db, FIXTURE_NIGHT, "email")).toBeUndefined();
    expect(needsDelivery(db, FIXTURE_NIGHT, email, T0)).toBe(false);
    await expect(email.send()).rejects.toThrow(/not configured/);
  });

  it("sends again with force (--resend), even after a send or an uncertain one", async () => {
    const { db, report: r } = report();
    const channel = counting();
    expect((await deliverOnce(db, channel, r, () => T0)).status).toBe("sent");
    expect((await deliverOnce(db, channel, r, () => T0)).status).toBe("already_sent");
    expect((await deliverOnce(db, channel, r, () => T0, { force: true })).status).toBe("sent");
    expect(channel.sends).toBe(2);
    expect(deliveryRow(db, FIXTURE_NIGHT, "test")?.attempts).toBe(2);
    db.prepare("UPDATE report_deliveries SET status = 'starting' WHERE channel = 'test'").run();
    expect((await deliverOnce(db, channel, r, () => T0)).status).toBe("uncertain");
    expect((await deliverOnce(db, channel, r, () => T0, { force: true })).status).toBe("sent");
    expect(listEvents(db, { type: "report_delivery_starting" }).at(-1)?.data).toMatchObject({
      resend: true,
      forced: true,
    });
  });
});
