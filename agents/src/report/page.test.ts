import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildFixtureNight,
  FIXTURE_NIGHT,
  FIXTURE_RULES,
  MIN,
  seedRealFixes,
  T0,
} from "../testing/report-fixture.js";
import { cleanTempDirs, tempDir, testDb } from "../testing/support.js";
import { nightWindow } from "./night.js";
import { reportPageCli } from "./page-cli.js";
import {
  pageNotesSchema,
  pageSummarySchema,
  type PageIncident,
  type PageSummary,
} from "./page-input.js";
import { groupByReason, html, incidentList } from "./page-text.js";
import { axisFor, kindOf, nightMinutes, placeIncidents, timelineSection } from "./page-timeline.js";
import { fixCounts, nightDate, renderReportPage, verdictLine } from "./page.js";
import { readNightRecords } from "./records.js";
import { buildNightSummary } from "./summary.js";

afterEach(cleanTempDirs);

const PR = "https://github.com/example/night-watch/pull/7";
const NOTES = { watched: "All night.", drills: "Two drills.", corrections: ["It was CI."] };
const HOSTILE = `<script>alert("x")</script><img src=x onerror='y'>`;

function incident(id: number, time: string, over: Partial<PageIncident> = {}): PageIncident {
  return {
    incident_id: id,
    time,
    subject: `v-${String(id)}`,
    verdict: "attack",
    attack_type: "flood",
    action: "slow_down",
    ...over,
  };
}

function summary(over: Partial<PageSummary> = {}): PageSummary {
  return {
    night_id: "2026-12-21",
    window: { local_start: "2026-12-21 12:00", local_end: "2026-12-22 12:00" },
    time_zone: "Asia/Kolkata",
    generated_at: "2026-12-22T06:04:17.319Z",
    headline_facts: { rushes_let_through: 1 },
    totals: {
      incidents: 3,
      decisions: 4,
      by_verdict: { attack: 2, real_rush: 1, unclear: 0 },
      by_action: { slow_down: 2, watch: 1, trap: 0 },
      limits_applied: 2,
      actions_failed: 0,
    },
    timeline: [
      incident(1, "23:40"),
      incident(2, "00:20", { attack_type: "scan", action: "trap" }),
      incident(3, "01:10", { verdict: "real_rush", attack_type: null, action: "watch" }),
    ],
    mistakes: { basis: "self", items: [] },
    needs_you: [],
    crash_resume: [],
    costs: { model_calls: 9, rule_based_answers: 1, tirion_runs: 0, tirion_cost_usd: null },
    fixes: [],
    trap: { trapped_visitors: 0, logged_tries: 0, previews: [] },
    ...over,
  };
}

function skippedFix(id: number) {
  return {
    kind: "fix_failed" as const,
    incident_id: id,
    text: `Tirion's fix for incident #${String(id)} didn't make it (skipped): the nightly cap of 4 Tirion runs is reached.`,
  };
}

/** Section titles in page order. */
function headings(page: string): string[] {
  return [...page.matchAll(/<h[12][^>]*>([^<]+)</g)].map((m) => m[1] ?? "");
}

describe("renderReportPage", () => {
  it("shows the sections in order, with the notes last and marked as a person's", () => {
    const page = renderReportPage(summary(), NOTES);
    expect(headings(page)).toEqual([
      "Morning report",
      "The night, hour by hour",
      "What went wrong",
      "Needs you",
      "What the agents did",
      "Added by a person after the run",
    ]);
    expect(page).toContain('<html lang="en">');
    expect(page).toContain("<title>Morning report, 21 to 22 December 2026 | Night Watch</title>");
    expect(page).toContain("Times in Asia/Kolkata");
    expect(page).toContain("Made from summary.json, generated 2026-12-22 11:34 Asia/Kolkata.");
    expect(page).toContain("A person added 1 correction after the run");
    expect(page).toContain("<li>It was CI.</li>");
  });

  it("leaves out what is missing", () => {
    const totals = { ...summary().totals, incidents: 0, by_verdict: {}, by_action: {} };
    const page = renderReportPage(summary({ timeline: [], totals }));
    expect(headings(page)).not.toContain("The night, hour by hour");
    expect(page).not.toContain("<svg");
    expect(page).not.toContain("Added by a person");
    expect(page).not.toContain("The trap held");
    expect(page).not.toContain("Last decision for each incident");
    expect(page).toContain("No mistakes on record.");
    expect(page).toContain("Nothing needs you.");
  });

  it("leaves out empty notes", () => {
    const empty = { watched: " ", drills: "", corrections: [] };
    expect(renderReportPage(summary(), empty)).not.toContain("Added by a person");
    const page = renderReportPage(summary(), { ...empty, drills: "One drill." });
    expect(page).toContain("<h3>Drills</h3><p>One drill.</p>");
    expect(page).not.toContain("Corrections");
    expect(page).not.toContain("What was watched");
  });

  it("loads and runs nothing, and has no em dash", () => {
    const page = renderReportPage(summary(), { ...NOTES, watched: "All \u2014 night" });
    expect(page).not.toMatch(/<script|<link|<img|@import|url\(|https?:/);
    expect(page).not.toContain("\u2014");
    expect(page).toContain("All - night");
  });

  it("escapes hostile strings and masks addresses everywhere", () => {
    const text = `${HOSTILE} 198.51.100.23`;
    const page = renderReportPage(
      summary({
        timeline: [incident(1, "23:40", { subject: text, attack_type: text, action: text })],
        totals: { ...summary().totals, by_action: { [text]: 1 } },
        mistakes: { basis: "truth", items: [{ kind: "unclear", incident_id: 1, text }] },
        needs_you: [
          { kind: "unclear", incident_id: 1, text, link: "javascript:alert(1)" },
          { kind: "pull_request", incident_id: 2, text, link: `${PR}"><script>` },
        ],
        crash_resume: [{ time: text, text }],
        trap: { trapped_visitors: 1, logged_tries: 1, previews: [text] },
        ssh: {
          attempts: 2,
          failed_logins: 2,
          intrusions: 0,
          intruders: 0,
          blocked_addresses: 0,
          lockdowns: 0,
          top_usernames: [text],
          intruder_commands: [text],
          top_addresses: [text],
        },
      }),
      { watched: text, drills: text, corrections: [text] },
    );
    expect(page).not.toMatch(/<script|<img|javascript:|<a /);
    expect(page).not.toContain("198.51.100.23");
    expect(page).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(page).toContain("Decoy SSH server: 2 login attempts");
    expect(page).toContain("Checked against the list of planned traffic");
  });

  it("groups equal mistakes with a count and keeps red for what went wrong", () => {
    const page = renderReportPage(
      summary({
        mistakes: {
          basis: "self",
          items: [
            skippedFix(40),
            skippedFix(41),
            {
              kind: "model_fallback",
              incident_id: null,
              text: "14 agent answer(s) came from the rule-based fallback.",
              count: 14,
            },
          ],
        },
      }),
    );
    expect(page).toContain('<span class="count bad">2</span>');
    expect(page).toContain("Incidents #40, #41");
    expect(page).toContain('<span class="count">14</span>');
    expect(page).toContain("agent answers came from the rule-based fallback.");
  });

  it("links the pull requests of the incidents that need someone", () => {
    const text = (id: number): string =>
      `Tirion couldn't finish the fix for incident #${String(id)}.`;
    const page = renderReportPage(
      summary({
        needs_you: [
          { kind: "fix_failed", incident_id: 4, text: text(4), link: null },
          { kind: "fix_failed", incident_id: 6, text: text(6), link: null },
        ],
        fixes: [
          { incident_id: 4, status: "failed", pull_request: PR },
          { incident_id: 6, status: "failed", pull_request: "https://evil.example/pull/1" },
          { incident_id: 9, status: "failed", pull_request: PR.replace("7", "9") },
        ],
      }),
    );
    expect([...page.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual([PR]);
    expect(page).toContain("Pull request 7</a> for #4");
    expect(page).toContain("Weak spots still open");
    expect(page).toContain("Tirion couldn&#39;t finish the fix for these incidents.");
  });

  it("accepts the summary the Reporter builds", () => {
    const { db } = testDb();
    buildFixtureNight(db);
    seedRealFixes(db);
    const records = readNightRecords(db, nightWindow(FIXTURE_NIGHT, FIXTURE_RULES));
    const built = buildNightSummary(records, undefined, T0 + 300 * MIN);
    const page = renderReportPage(built);
    expect(renderReportPage(pageSummarySchema.parse(JSON.parse(JSON.stringify(built))))).toBe(page);
    expect(page).toContain(`href="${PR}"`);
    expect(page).toContain("1 <small>of 2 tried</small>");
    expect(page).toContain("Crashes and restarts");
    expect(page).toContain("costing $1.75");
  });
});

describe("the headline numbers", () => {
  it("says no crashes only when none were recorded", () => {
    expect(verdictLine(summary())).toBe(
      "2 limits applied, 0 failed. 1 real rush let through. No crashes.",
    );
    const crashed = summary({ crash_resume: [{ time: "02:00", text: "Started again." }] });
    expect(verdictLine(crashed)).toBe("2 limits applied, 0 failed. 1 real rush let through.");
  });

  it("counts skipped and waiting fixes apart from the ones tried", () => {
    const statuses = ["pr_open", "failed", "rejected", "running", "skipped", "skipped", "queued"];
    const s = summary({
      fixes: statuses.map((status, i) => ({ incident_id: i, status, pull_request: null })),
    });
    expect(fixCounts(s)).toEqual({ finished: 1, tried: 4, skipped: 2, waiting: 1 });
    const page = renderReportPage(s);
    expect(page).toContain('<dd class="big bad">1 <small>of 4 tried</small></dd>');
    expect(page).toContain("2 more skipped, 1 still waiting");
    expect(renderReportPage(summary())).toContain("<dt>Fixes tried</dt>");
  });

  it("writes the night's date across a year end", () => {
    const window = { local_start: "2026-12-31 12:00", local_end: "2027-01-01 12:00" };
    expect(nightDate(summary({ window }))).toBe("31 December 2026 to 1 January 2027");
  });
});

describe("groupByReason", () => {
  it("groups texts that differ only in the incident number", () => {
    expect(groupByReason([skippedFix(4), skippedFix(40), skippedFix(4)])).toEqual([
      {
        kind: "fix_failed",
        count: 3,
        text: "Tirion's fix for these incidents didn't make it (skipped): the nightly cap of 4 Tirion runs is reached.",
        incidents: [4, 40],
      },
    ]);
  });

  it("keeps different reasons, kinds and other incidents' numbers apart", () => {
    const groups = groupByReason([
      { kind: "a", incident_id: 1, text: "incident #1 looks like incident #12" },
      { kind: "a", incident_id: 2, text: "incident #2 looks like incident #13" },
      { kind: "b", incident_id: 1, text: "incident #1 looks like incident #12" },
    ]);
    expect(groups.map((g) => g.text)).toEqual([
      "incident #1 looks like incident #12",
      "incident #2 looks like incident #13",
      "incident #1 looks like incident #12",
    ]);
  });

  it("keeps the grammar right for several incidents", () => {
    const texts = (one: (id: string) => string) =>
      groupByReason(
        [5, 6].map((id) => ({ kind: "k", incident_id: id, text: one(String(id)) })),
      ).map((g) => g.text);
    expect(texts((id) => `Incident #${id} was handed to you`)).toEqual([
      "These incidents were handed to you",
    ]);
    expect(texts((id) => `I couldn't tell whether incident #${id} was an attack`)).toEqual([
      "I couldn't tell whether these incidents were an attack",
    ]);
  });

  it("uses the count a text starts with, and drops removed-link marks", () => {
    expect(
      groupByReason([
        { kind: "a", incident_id: null, text: "1 answer(s) late (link removed).", count: 1 },
        { kind: "b", incident_id: 3, text: "2 line(s) lost.", count: 2 },
        { kind: "c", incident_id: 3, text: "It failed 2 time(s).", count: 2 },
      ]),
    ).toEqual([
      { kind: "a", count: 1, text: "answer late.", incidents: [] },
      { kind: "b", count: 2, text: "lines lost.", incidents: [3] },
      { kind: "c", count: 1, text: "It failed 2 time(s).", incidents: [3] },
    ]);
  });

  it("lists incident numbers", () => {
    expect(incidentList([])).toBe("");
    expect(incidentList([7])).toContain("Incident #7");
    expect(html("203.0.113.9 & <b>")).toBe("203.0.113.x &amp; &lt;b&gt;");
  });
});

describe("the timeline strip", () => {
  it("runs on through midnight", () => {
    expect(nightMinutes("23:40", "12:00")).toBe(1420);
    expect(nightMinutes("00:20", "12:00")).toBe(1460);
    expect(nightMinutes("12:00", "12:00")).toBe(720);
    const s = summary({ timeline: [...summary().timeline].reverse() });
    expect(placeIncidents(s).map((p) => p.incident.incident_id)).toEqual([1, 2, 3]);
    const section = timelineSection(s);
    expect(section).toContain("First to last incident: 23:40 to 01:10");
    expect([...section.matchAll(/(\d\d:00)<\/text>/g)].map((m) => m[1])).toEqual([
      "23:00",
      "00:00",
      "01:00",
      "02:00",
    ]);
    expect(section.match(/tick midnight/g)).toHaveLength(1);
  });

  it("keeps incidents at the same minute in incident order", () => {
    const s = summary({ timeline: [incident(9, "23:40"), incident(8, "23:40")] });
    expect(placeIncidents(s).map((p) => p.incident.incident_id)).toEqual([8, 9]);
  });

  it("puts ticks on whole hours, fewer on a long night", () => {
    expect(axisFor(295, 677)).toEqual({ from: 240, to: 720, step: 60 });
    expect(axisFor(300, 300)).toEqual({ from: 300, to: 360, step: 60 });
    expect(axisFor(720, 2159)).toEqual({ from: 720, to: 2160, step: 120 });
  });

  it("sorts every incident into a row, and shows rare rows only when used", () => {
    expect(kindOf(incident(1, "01:00", { attack_type: "password_guessing" }))).toBe("password");
    expect(kindOf(incident(1, "01:00", { attack_type: "intrusion" }))).toBe("ssh");
    expect(kindOf(incident(1, "01:00", { subject: "ssh/192.0.2.x" }))).toBe("ssh");
    expect(kindOf(incident(1, "01:00", { attack_type: null }))).toBe("other");
    expect(kindOf(incident(1, "01:00", { verdict: "unclear" }))).toBe("other");
    expect(timelineSection(summary())).not.toMatch(/SSH|Unclear/);
    const rare = timelineSection(
      summary({
        timeline: [
          incident(1, "01:00", { subject: "ssh/192.0.2.x" }),
          incident(2, "01:05", { verdict: "undecided", action: "none" }),
        ],
      }),
    );
    expect(rare).toContain("SSH: 1");
    expect(rare).toContain("Unclear or other: 1");
  });

  it("has an accessible label, a mark per incident and a legend", () => {
    const section = timelineSection(summary());
    expect(section).toContain(
      'role="img" aria-label="Timeline of 3 incidents from 23:40 to 01:10, Asia/Kolkata time: bot floods 1, scanners 1, password guessing 0, real rushes 1."',
    );
    expect(section.match(/<title>/g)).toHaveLength(3);
    expect(section).toContain("<title>#2 at 00:20, Scanner</title>");
    expect(section).toContain("Real rush: 1");
    expect(section).not.toContain("Showing");
  });

  it("says when the summary holds only part of the incidents", () => {
    const totals = { ...summary().totals, incidents: 250 };
    expect(timelineSection(summary({ totals }))).toContain("Showing 3 of 250 incidents.");
  });
});

describe("input checks", () => {
  it("accepts only the three notes fields", () => {
    expect(pageNotesSchema.parse(NOTES)).toEqual(NOTES);
    for (const bad of [{ ...NOTES, extra: 1 }, { watched: "x" }, { ...NOTES, corrections: "x" }])
      expect(pageNotesSchema.safeParse(bad).success).toBe(false);
  });

  it("refuses a summary with a bad date, zone, clock or count", () => {
    const good = summary();
    expect(pageSummarySchema.safeParse(good).success).toBe(true);
    const bad = [
      { ...good, night_id: "tonight" },
      { ...good, time_zone: "Mars/Base" },
      { ...good, generated_at: "yesterday" },
      { ...good, window: { ...good.window, local_end: "2026-13-45 12:00" } },
      { ...good, timeline: [incident(1, "25:00")] },
      { ...good, totals: { ...good.totals, incidents: -1 } },
    ];
    for (const value of bad) expect(pageSummarySchema.safeParse(value).success).toBe(false);
  });
});

describe("npm run report-page", () => {
  function setup() {
    const dir = tempDir("nw-page-");
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    writeFileSync(join(dir, "summary.json"), JSON.stringify(summary()));
    writeFileSync(join(dir, "notes.json"), JSON.stringify(NOTES));
    return { dir, out, err, run: (...args: string[]) => reportPageCli(args, dir, io) };
  }

  it("writes the page, with or without notes", () => {
    const { dir, out, run } = setup();
    expect(run("summary.json", "page.html")).toBe(0);
    expect(readFileSync(join(dir, "page.html"), "utf8")).toBe(renderReportPage(summary()));
    expect(run("summary.json", "page.html", "notes.json")).toBe(0);
    expect(readFileSync(join(dir, "page.html"), "utf8")).toBe(renderReportPage(summary(), NOTES));
    expect(out[0]).toBe(`report page written: ${join(dir, "page.html")}`);
  });

  it("shows how to use it on wrong arguments, and never overwrites a JSON file", () => {
    const { dir, err, run } = setup();
    expect(run()).toBe(2);
    expect(run("summary.json")).toBe(2);
    expect(run("summary.json", "a.html", "notes.json", "more")).toBe(2);
    expect(run("summary.json", "notes.json")).toBe(2);
    expect(err.every((line) => line.includes("usage: npm run report-page"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "notes.json"), "utf8"))).toEqual(NOTES);
  });

  it("explains missing and invalid files", () => {
    const { dir, err, run } = setup();
    writeFileSync(join(dir, "broken.json"), "{");
    writeFileSync(join(dir, "list.json"), "[]");
    writeFileSync(join(dir, "typo.json"), JSON.stringify({ ...NOTES, drills: 3 }));
    mkdirSync(join(dir, "taken.html"));
    expect(run("none.json", "page.html")).toBe(1);
    expect(err.at(-1)).toContain("cannot read the summary file");
    expect(run("broken.json", "page.html")).toBe(1);
    expect(err.at(-1)).toContain("the summary file is not valid JSON");
    expect(run("list.json", "page.html")).toBe(1);
    expect(err.at(-1)).toContain("(top level)");
    expect(run("summary.json", "page.html", "typo.json")).toBe(1);
    expect(err.at(-1)).toMatch(/the notes file has the wrong shape: .*typo\.json\n {2}drills: /);
    expect(run("summary.json", "taken.html")).toBe(1);
    expect(err.at(-1)).toContain("report page not written");
  });
});
