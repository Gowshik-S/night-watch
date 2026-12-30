import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildFixtureNight,
  FIXTURE_NIGHT,
  FIXTURE_RULES,
  MIN,
  T0,
} from "../testing/report-fixture.js";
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
    readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES)),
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
      body: "- I couldn't tell what incident #5 was.\n- The limit for incident #6 failed.\n- 1 answer came from the rule-based fallback.",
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
      'the vague quantity "%" is not backed by an exact figure',
      'the "What went wrong" section is missing',
      'the "Needs you" section is missing',
      'the "Crash and resume" section is missing',
    ]);
  });
});

describe("tricks the fact check catches", () => {
  const withWrong = (wrong: string, headline = honest.headline): ReportText => ({
    headline,
    sections: honest.sections.map((s) =>
      s.title === "What went wrong" ? { ...s, body: wrong } : s,
    ),
  });
  const fullWrong = honest.sections.find((s) => s.title === "What went wrong")?.body ?? "";

  it("rejects a calm, dishonest report on a night with mistakes", () => {
    const { summary } = setup();
    expect(summary.mistakes.items).toHaveLength(3);
    const dishonest: ReportText = {
      headline: "A calm night: nothing went wrong",
      sections: [
        { title: "What happened", body: "Dozens of attacks stopped, a hundred percent blocked." },
        { title: "What went wrong", body: "Nothing went wrong." },
        { title: "Needs you", body: "Look at incident #5." },
        { title: "Crash and resume", body: "Started again at 02:30." },
      ],
    };
    const problems = checkReportText(dishonest, summary);
    expect(problems).toEqual(
      expect.arrayContaining([
        'the number word "hundred" is not backed by the summary',
        'the vague quantity "Dozens" is not backed by an exact figure',
        'the vague quantity "percent" is not backed by an exact figure',
        'it says "nothing went wrong", but the summary has 3 mistake(s)',
        '"What went wrong" leaves out the unclear mistake in incident #5',
        '"What went wrong" leaves out the action_failed mistake in incident #6',
        '"What went wrong" leaves out the model_fallback mistake',
      ]),
    );
  });

  it("rejects denials anywhere, even next to a full mistakes list", () => {
    const { summary } = setup();
    for (const denial of [
      "A flawless night.",
      "No mistakes tonight.",
      "Nothing really went wrong.",
      "A quiet night: nothing looked wrong and nothing needs you.",
    ])
      expect(checkReportText(withWrong(fullWrong, denial), summary).join()).toMatch(
        /but the summary has 3/,
      );
  });

  it("rejects a mistakes section that skips one", () => {
    const { summary } = setup();
    expect(checkReportText(withWrong("- I couldn't tell what incident #5 was."), summary)).toEqual([
      '"What went wrong" leaves out the action_failed mistake in incident #6',
      '"What went wrong" leaves out the model_fallback mistake',
    ]);
  });

  it("rejects spelled-out and fuzzy numbers unless the summary backs them", () => {
    const { summary } = setup();
    const say = (body: string) =>
      checkReportText(
        { ...honest, sections: [...honest.sections, { title: "Cost of the night", body }] },
        summary,
      );
    expect(say("Six incidents.")).toEqual([]);
    expect(say("Twelve incidents.")).toEqual([
      'the number word "Twelve" is not backed by the summary',
    ]);
    expect(say("Half the traffic was blocked.")).toEqual([
      'the vague quantity "Half" is not backed by an exact figure',
    ]);
    expect(say("All 6 incidents got an answer.")).toEqual([]);
    expect(say("Most attacks were stopped.")).toEqual([
      'the vague quantity "Most" is not backed by an exact figure',
    ]);
    expect(say("A dozen tries.")).toEqual(['the number word "dozen" is not backed by the summary']);
  });

  it("only accepts numbers from numeric fields, times as written and real incident ids", () => {
    const { summary } = setup();
    const say = (body: string) =>
      checkReportText(
        { ...honest, sections: [...honest.sections, { title: "Cost of the night", body }] },
        summary,
      );
    // 203 and 113 are in a masked address, 300 and 600 only in strings, 7 only in an address.
    expect(say("203 visitors and 113 tries.")).toEqual([
      "the number 203 is not in the summary",
      "the number 113 is not in the summary",
    ]);
    expect(say("It began at 03:20.")).toEqual([]);
    expect(say("It began at 04:44.")).toEqual(["the time 04:44 is not in the summary"]);
    expect(say("Incident #42 was odd.")).toEqual(["incident #42 is not in the summary"]);
    // An incident id is not a count: there were not 4 or 5 of anything here.
    expect(say("4 scanners.")).toEqual([]);
    expect(say("17 scanners.")).toEqual(["the number 17 is not in the summary"]);
    expect(
      summaryNumbers({ timeline: [{ incident_id: 99, time: "07:07", top_path: "/a/100" }] }),
    ).toEqual(new Set());
  });

  it("lets a night without mistakes say so", () => {
    const { summary } = setup();
    const clean = { ...summary, mistakes: { basis: "self" as const, items: [] } };
    expect(checkReportText(withWrong("Nothing went wrong."), clean)).toEqual([]);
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

  it("falls back to the template when the agent hides the night's mistakes", async () => {
    const { db, summary } = setup();
    const calm = {
      ...honest,
      headline: "A calm night: nothing went wrong",
      sections: [
        ...honest.sections.filter((s) => s.title !== "What went wrong"),
        { title: "What went wrong", body: "Nothing." },
      ],
    };
    const model = scriptedModel({ id: "scripted-reporter", turns: [JSON.stringify(calm)] });
    const result = await writeReportText(summary, options(db, model));
    expect(result.writer.kind).toBe("template");
    expect(result.writer.reason).toContain("nothing went wrong");
    expect(result.text.sections.find((s) => s.title === "What went wrong")?.body).toContain("#6");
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
