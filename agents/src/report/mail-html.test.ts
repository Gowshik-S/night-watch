import { afterEach, describe, expect, it } from "vitest";
import { fixtureReport } from "../testing/mail-fixture.js";
import { cleanTempDirs } from "../testing/support.js";
import {
  EMAIL_TIMELINE_ROWS,
  emailHtml,
  emailMarkdown,
  emailSubject,
  MAX_EMAIL_MARKDOWN_CHARS,
  reportSections,
  shortTimeline,
} from "./email-message.js";
import { escapeHtml, inlineHtml, markdownToHtml } from "./mail-html.js";

afterEach(cleanTempDirs);

const PR = "https://github.com/o/r/pull/7";

describe("markdownToHtml", () => {
  it("escapes every bit of HTML, in text, cells, code and headings", () => {
    const html = markdownToHtml(
      [
        "# <script>alert(1)</script>",
        "Hello <img src=x onerror=alert(1)> & \"quotes\" 'too'",
        "",
        "| a | <b>b</b> |",
        "|---|---|",
        "| <iframe> | `</code><script>` |",
        "",
        "```",
        "</pre><script>x()</script>",
        "```",
      ].join("\n"),
    );
    expect(html).not.toMatch(/<(script|img|iframe|b>)/);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain(
      "&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quotes&quot; &#39;too&#39;",
    );
    expect(html).toContain("&lt;/code&gt;&lt;script&gt;");
    expect(html).toContain("&lt;/pre&gt;&lt;script&gt;x()&lt;/script&gt;");
    expect(escapeHtml(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");
  });

  it("turns headings, paragraphs, lists, rules and code blocks into styled HTML", () => {
    const html = markdownToHtml(
      "## What happened\n\nLine one\nline two\n\n- first\n- **second**\n\n---\n\n```text\n02:00  hi\n```\n###### small",
    );
    expect(html).toMatch(/^<h2 style="[^"]+">What happened<\/h2>/);
    expect(html).toContain(">Line one<br>line two</p>");
    expect(html).toMatch(
      /<ul style="[^"]+"><li style="[^"]+">first<\/li><li style="[^"]+"><strong>second<\/strong><\/li><\/ul>/,
    );
    expect(html).toContain("<hr style=");
    expect(html).toContain("><code>02:00  hi</code></pre>");
    expect(html).toContain("<h3");
  });

  it("makes tables with a header row and the same number of cells per row", () => {
    const html = markdownToHtml("| Time | Who |\n|---|:---:|\n| 02:00 | v-1 |\n| 03:00 |\n\nafter");
    expect(html).toContain("<thead><tr><th");
    expect(html.match(/<tr>/g)).toHaveLength(3);
    expect(html.match(/<td /g)).toHaveLength(4);
    expect(html).toContain(">after</p>");
    // A row of pipes without a separator under it is a paragraph.
    expect(markdownToHtml("| just | text |")).toMatch(/^<p /);
  });

  it("handles bold, italic and code, and leaves unmatched markers alone", () => {
    const links = new Set<string>();
    expect(inlineHtml("**a** _b_ `c`", links)).toMatch(
      /^<strong>a<\/strong> <em>b<\/em> <code style="[^"]+">c<\/code>$/,
    );
    expect(inlineHtml("snake_case_name and ANTHROPIC_API_KEY", links)).toBe(
      "snake_case_name and ANTHROPIC_API_KEY",
    );
    expect(inlineHtml("**open _open `open", links)).toBe("**open _open `open");
    expect(inlineHtml("a **** b", links)).toBe("a **** b");
    expect(inlineHtml("_Night 2026-12-17 (a to b UTC)._", links)).toBe(
      "<em>Night 2026-12-17 (a to b UTC).</em>",
    );
  });

  it("links only the exact allowed pull request URLs", () => {
    const html = markdownToHtml(
      `Approve ${PR}. Not https://github.com/o/r/pull/8 or https://evil.example/x or javascript:alert(1)`,
      new Set([PR, "https://evil.example/x"]),
    );
    expect(html).toContain(`<a href="${PR}" style="`);
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain("Not https://github.com/o/r/pull/8 or https://evil.example/x or");
  });

  it("stays linear on hostile input", () => {
    const hostile = [
      "_".repeat(50_000),
      "*".repeat(50_000),
      "`a".repeat(25_000),
      "| ".repeat(25_000),
    ];
    for (const text of hostile) {
      const started = performance.now();
      markdownToHtml(`${text}\n${text}`);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});

describe("the email", () => {
  it("has a one-line subject with the night and headline", () => {
    const report = fixtureReport();
    expect(emailSubject(report)).toBe(
      `Night Watch morning report: 2026-12-17 · ${report.headline}`,
    );
    expect(emailSubject({ ...report, headline: "" })).toBe(
      "Night Watch morning report: 2026-12-17",
    );
    const long = emailSubject({ ...report, headline: `from 198.51.100.23\n${"x".repeat(500)}` });
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long).toContain("198.51.100.x");
    expect(long).not.toContain("\n");
  });

  it("carries the report's sections and leaves out the night-shift log and closing note", () => {
    const report = fixtureReport();
    const md = emailMarkdown(report);
    for (const title of [
      "What happened",
      "What went wrong",
      "Server cost saved",
      "Needs you",
      "Crash and resume",
      "Cost of the night",
      "Timeline",
    ])
      expect(md).toContain(`## ${title}`);
    expect(md).not.toContain("Night-shift log");
    expect(md).not.toContain("Written from the fixed template");
    expect(md).toContain(`**${report.headline}**`);
    expect(md).not.toMatch(/\d+\.\d+\.\d+\.(?!x)\d+/);
    expect(emailMarkdown({ ...report, resend: true })).toContain("may be a duplicate");
    const huge = { ...report, markdown: `## What happened\n\n${"word ".repeat(20_000)}` };
    expect(emailMarkdown(huge).length).toBeLessThanOrEqual(MAX_EMAIL_MARKDOWN_CHARS);
  });

  it("shows only the first timeline rows", () => {
    const rows = Array.from({ length: 20 }, (_, i) => `| ${String(i)} | x |`);
    const lines = ["", "| T | W |", "|---|---|", ...rows, "", "…and 5 more in summary.json."];
    const short = shortTimeline(lines);
    expect(short.filter((l) => l.startsWith("|"))).toHaveLength(EMAIL_TIMELINE_ROWS + 2);
    expect(short.at(-1)).toBe(
      `_Showing the first ${String(EMAIL_TIMELINE_ROWS)} of 20 incidents; the full report has the rest._`,
    );
    expect(short.join("\n")).not.toContain("…and 5 more");
    expect(shortTimeline(["| T |", "|---|", "| 1 |"])).toEqual(["| T |", "|---|", "| 1 |"]);
    expect([...reportSections("intro\n## A\none\n---\nnote").entries()]).toEqual([["A", ["one"]]]);
  });

  it("renders a full HTML page with a plain footer", () => {
    const report = fixtureReport();
    const html = emailHtml(report, {
      server: "night<box>",
      atMs: Date.parse("2026-12-18T06:30:00Z"),
    });
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("Sent by Night Watch from nightbox at 2026-12-18 06:30 UTC.");
    expect(html).toContain(`The full report is ${report.reportPath} on nightbox.`);
    expect(html).not.toContain("<script");
    expect(html.length).toBeLessThan(150_000);
    expect(emailHtml(report, { server: "", atMs: 0 })).toContain("from this server at");
  });
});
