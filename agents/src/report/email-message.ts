import { localDateTime } from "@night-watch/shared";
import type { RenderedReport } from "./channel.js";
import { escapeHtml, markdownToHtml, STYLES } from "./mail-html.js";
import { maskAddresses, safeHeadline, safeText } from "./privacy.js";
import { allowedLinks, SECTION_TITLES } from "./template.js";

/** Sections the email carries, in order (the night-shift log stays in the full report). */
export const EMAIL_SECTIONS: readonly string[] = [...SECTION_TITLES, "Timeline"];
/** Timeline rows the email shows; the rest are in the full report. */
export const EMAIL_TIMELINE_ROWS = 12;
/** The email's Markdown is cut here, keeping the message far below Graph's 4 MB limit. */
export const MAX_EMAIL_MARKDOWN_CHARS = 40_000;
export const MAX_SUBJECT_CHARS = 200;

/** `Night Watch morning report: <night id> · <headline>`, one plain line. */
export function emailSubject(report: RenderedReport): string {
  const start = `Night Watch morning report: ${report.nightId}`;
  const headline = safeHeadline(report.headline, MAX_SUBJECT_CHARS - start.length - 3);
  return maskAddresses(headline === "" ? start : `${start} · ${headline}`);
}

/**
 * The report's `## Title` sections, keyed by title, each without its heading line. A `---` line
 * (the report's closing note) ends the last one.
 */
export function reportSections(markdown: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of markdown.split("\n")) {
    if (line.trim() === "---") {
      current = undefined;
    } else if (line.startsWith("## ")) {
      current = [];
      sections.set(line.slice(3).trim(), current);
    } else current?.push(line);
  }
  return sections;
}

/** The timeline section with its table cut to the first `max` rows. */
export function shortTimeline(lines: readonly string[], max = EMAIL_TIMELINE_ROWS): string[] {
  const rows = lines.filter((l) => l.startsWith("|")).length - 2;
  if (rows <= max) return [...lines];
  let seen = 0;
  const kept = lines.filter((line) => {
    if (!line.startsWith("|")) return !line.startsWith("…and ");
    seen += 1;
    return seen <= max + 2;
  });
  return [
    ...kept,
    "",
    `_Showing the first ${String(max)} of ${String(rows)} incidents; the full report has the rest._`,
  ];
}

/** The Markdown the email is made from: the report's own words, sections and first timeline rows. */
export function emailMarkdown(report: RenderedReport): string {
  const s = report.summary;
  const sections = reportSections(report.markdown);
  const parts = [
    "# Good morning. Here's last night.",
    `_Night ${s.night_id} (${s.window.local_start} to ${s.window.local_end} ${s.time_zone})._`,
  ];
  if (report.resend === true)
    parts.push("_Sent again: an earlier send was interrupted, so this may be a duplicate._");
  parts.push(`**${safeHeadline(report.headline)}**`);
  for (const title of EMAIL_SECTIONS) {
    const body = sections.get(title);
    if (body === undefined) continue;
    const lines = title === "Timeline" ? shortTimeline(body) : body;
    parts.push(`## ${title}`, lines.join("\n").trim());
  }
  const markdown = maskAddresses(parts.join("\n\n"));
  return markdown.length > MAX_EMAIL_MARKDOWN_CHARS
    ? `${markdown.slice(0, MAX_EMAIL_MARKDOWN_CHARS - 1)}…`
    : markdown;
}

export interface Footer {
  /** The machine Night Watch runs on. */
  readonly server: string;
  readonly atMs: number;
}

/** The whole email body: a centred white card with the report, then a plain footer. */
export function emailHtml(report: RenderedReport, footer: Footer): string {
  const zone = report.summary.time_zone;
  const server = safeText(footer.server, 80) || "this server";
  const sentAt = `${localDateTime(footer.atMs, zone)} ${zone}`;
  const content = markdownToHtml(emailMarkdown(report), allowedLinks(report.summary));
  const small = `${STYLES.p}font-size:12px;color:#57606a;margin:0 0 4px 0;`;
  const notes = [
    `The full report is ${report.reportPath} on ${server}. Server cost saved is an estimate. Addresses are masked.`,
    `Sent by Night Watch from ${server} at ${sentAt}.`,
  ]
    .map((line) => `<p style="${small}">${escapeHtml(maskAddresses(line))}</p>`)
    .join("\n");
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(emailSubject(report))}</title></head>`,
    '<body style="margin:0;padding:0;background-color:#f4f5f7;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f5f7;"><tr><td align="center" style="padding:24px 12px;">',
    '<table role="presentation" width="680" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:680px;background-color:#ffffff;border:1px solid #e1e4e8;border-radius:6px;"><tr><td style="padding:24px 28px;">',
    content,
    `<hr style="${STYLES.hr}">`,
    notes,
    "</td></tr></table>",
    "</td></tr></table>",
    "</body>",
    "</html>",
  ].join("\n");
}
