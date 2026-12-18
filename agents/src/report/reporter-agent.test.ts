import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { buildFixtureNight, FIXTURE_NIGHT, MIN, T0 } from "../testing/report-fixture.js";
import { cleanTempDirs, testDb } from "../testing/support.js";
import { nightWindow } from "./night.js";
import { readNightRecords } from "./records.js";
import {
  checkReportText,
  numbersIn,
  REPORTER_ID,
  reporterCallsUsed,
  SUMMARY_BEGIN,
  summaryNumbers,
  writeReportText,
} from "./reporter-agent.js";
import { buildNightSummary } from "./summary.js";
import type { ReportText } from "./template.js";

afterEach(cleanTempDirs);

function setup() {
  const { db } = testDb();
  buildFixtureNight(db);
  const summary = buildNightSummary(
    readNightRecords(db, nightWindow(FIXTURE_NIGHT)),
    undefined,
    T0 + 300 * MIN,
  );
  return { db, summary };
}

const honest: ReportText = {
  headline: "A busy night: 3 attacks stopped, 1 real rush let through, 1 thing needs you.",
  sections: [
    { title: "What happened", body: "6 incidents. 400 requests turned away." },
    {
      title: "What went wrong",
      body: "- I couldn't tell what incident #5 was.\n- A limit failed.",
    },
    { title: "Needs you", body: "Look at incident #5." },
    { title: "Crash and resume", body: "Stopped around 02:21, started again at 02:30." },
    { title: "Server cost saved", body: "An estimate: about 2 s of server time and 0.4 MB." },
  ],
};

describe("number checks", () => {
  it("reads numbers the way people write them", () => {
    expect(numbersIn("1,234 requests at 03:12, 0.4 MB, #5")).toEqual([1234, 3, 12, 0.4, 5]);
  });

  it("accepts text that only uses the summary's numbers", () => {
    const { summary } = setup();
    expect(summaryNumbers(summary).has(400)).toBe(true);
    expect(checkReportText(honest, summary)).toEqual([]);
  });

  it("rejects an invented number and a missing mistakes section", () => {
    const { summary } = setup();
    const invented: ReportText = {
      headline: "A busy night: 47 attacks stopped.",
      sections: [{ title: "What happened", body: "We saved 99% of the server." }],
    };
    expect(checkReportText(invented, summary)).toEqual([
      "the number 47 is not in the summary",
      "the number 99 is not in the summary",
      'the "What went wrong" section is missing',
      'the "Needs you" section is missing',
      'the "Crash and resume" section is missing',
    ]);
  });
});

describe("writeReportText", () => {
  const options = (
    db: ReturnType<typeof setup>["db"],
    provider: ReturnType<typeof scriptedModel> | undefined,
    maxCalls = 2,
  ) => ({
    db,
    provider,
    maxCalls,
    now: () => T0 + 300 * MIN,
  });

  it("uses the agent's text when it passes every check, sending the summary as a data block", async () => {
    const { db, summary } = setup();
    const model = scriptedModel({ id: "scripted-reporter", turns: [JSON.stringify(honest)] });
    const result = await writeReportText(summary, options(db, model));
    expect(result).toEqual({ text: honest, writer: { kind: "agent" } });
    expect(model.requests[0]?.agent.id).toBe(REPORTER_ID);
    expect(model.requests[0]?.tools ?? []).toEqual([]);
    const sent = model.requests[0]?.messages.findLast((m) => m.role === "user")?.content;
    expect(sent).toContain(SUMMARY_BEGIN);
    expect(reporterCallsUsed(db, FIXTURE_NIGHT)).toBe(2);
  });

  it("falls back to the template when the agent invents a number", async () => {
    const { db, summary } = setup();
    const bad = { ...honest, headline: "A busy night: 12 real visitors slowed for 40 seconds." };
    const model = scriptedModel({ id: "scripted-reporter", turns: [JSON.stringify(bad)] });
    const result = await writeReportText(summary, options(db, model));
    expect(result.writer.kind).toBe("template");
    expect(result.writer.reason).toContain("the number 12 is not in the summary");
    expect(result.text.headline).toBe(
      "A busy night: 3 attacks stopped, 1 real rush let through, 1 thing needs you.",
    );
  });

  it("falls back on an invalid answer, with no model, and when the night's cap is used up", async () => {
    const { db, summary } = setup();
    const broken = scriptedModel({
      id: "scripted-reporter",
      turns: ["not json", "still not json"],
    });
    expect((await writeReportText(summary, options(db, broken))).writer.reason).toMatch(
      /invalid|failed/,
    );
    const again = scriptedModel({ id: "scripted-reporter", turns: [JSON.stringify(honest)] });
    expect((await writeReportText(summary, options(db, again))).writer.reason).toBe(
      "the report's model call cap of 2 was reached",
    );
    expect(again.calls).toBe(0);
    expect((await writeReportText(summary, options(db, undefined))).writer.reason).toBe(
      "no model configured",
    );
    expect((await writeReportText(summary, options(db, again, 0))).writer.reason).toBe(
      "the report's model call cap is 0",
    );
  });

  it("falls back when the model call throws", async () => {
    const { db, summary } = setup();
    const failing = scriptedModel({
      id: "scripted-reporter",
      turns: [
        () => {
          throw new Error("provider down");
        },
      ],
    });
    const result = await writeReportText(summary, options(db, failing, 1));
    expect(result.writer.kind).toBe("template");
  });
});
