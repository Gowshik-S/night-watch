import { PR_URL } from "./views.js";

/**
 * A small, safe Markdown to HTML converter for the morning report email. Everything is escaped
 * first, so no HTML from the report can survive; then headings, paragraphs, bullet lists, tables,
 * code blocks, `**bold**`, `_italic_` and `` `code` `` become HTML with inline styles that render
 * in Outlook and Gmail. The only links are the exact pull request links allowed. Linear time: each
 * block is read once, and an inline marker with no closing partner stops that marker's search for
 * the rest of the text.
 */

const FONT = "font-family:'Segoe UI',Arial,Helvetica,sans-serif;";
const MONO = "font-family:Consolas,'Courier New',monospace;";

export const STYLES = {
  h1: `${FONT}font-size:22px;line-height:1.3;color:#1f2328;margin:0 0 12px 0;`,
  h2: `${FONT}font-size:17px;line-height:1.3;color:#1f2328;margin:22px 0 8px 0;padding-bottom:4px;border-bottom:1px solid #e1e4e8;`,
  h3: `${FONT}font-size:15px;line-height:1.3;color:#1f2328;margin:18px 0 6px 0;`,
  p: `${FONT}font-size:15px;line-height:1.5;color:#1f2328;margin:0 0 12px 0;`,
  ul: `${FONT}font-size:15px;line-height:1.5;color:#1f2328;margin:0 0 12px 0;padding-left:22px;`,
  li: "margin:0 0 4px 0;",
  table: `${FONT}font-size:13px;line-height:1.4;color:#1f2328;border-collapse:collapse;margin:0 0 12px 0;width:100%;`,
  th: "text-align:left;padding:6px 8px;border:1px solid #d0d7de;background-color:#f6f8fa;font-weight:bold;",
  td: "text-align:left;padding:6px 8px;border:1px solid #d0d7de;vertical-align:top;",
  pre: `${MONO}font-size:12px;line-height:1.45;color:#1f2328;background-color:#f6f8fa;border:1px solid #e1e4e8;border-radius:4px;padding:10px 12px;margin:0 0 12px 0;white-space:pre-wrap;word-break:break-word;`,
  code: `${MONO}font-size:13px;background-color:#f6f8fa;padding:1px 4px;border-radius:3px;`,
  a: "color:#0969da;text-decoration:underline;",
  hr: "border:0;border-top:1px solid #e1e4e8;margin:18px 0;",
} as const;

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** `text` with every HTML-special character escaped. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESCAPES[ch] ?? ch);
}

const isWordChar = (ch: string | undefined): boolean =>
  ch !== undefined && /^[\p{L}\p{N}]$/u.test(ch);
const isSpace = (ch: string | undefined): boolean => ch === undefined || /^\s$/.test(ch);

/** Where the `_` closing an italic opened before `from` is, or -1. */
function italicClose(text: string, from: number): number {
  for (let j = from; j < text.length; j += 1)
    if (text[j] === "_" && !isSpace(text[j - 1]) && !isWordChar(text[j + 1])) return j;
  return -1;
}

/** The end of the run of non-space characters starting at `from`. */
function tokenEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && !isSpace(text[end])) end += 1;
  return end;
}

/** Trailing punctuation that ends a sentence, not a link. */
function trimPunctuation(token: string): string {
  let end = token.length;
  while (end > 0 && ".,;:!?)".includes(token[end - 1] ?? "")) end -= 1;
  return token.slice(0, end);
}

interface Closers {
  code: boolean;
  bold: boolean;
  italic: boolean;
}

/** Inline markup of one (already escaped) line or cell. */
export function inlineHtml(text: string, links: ReadonlySet<string>): string {
  let out = "";
  let i = 0;
  // Set once a marker has no closing partner left, so it is never searched for again.
  const none: Closers = { code: false, bold: false, italic: false };
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "`" && !none.code) {
      const end = text.indexOf("`", i + 1);
      if (end !== -1) {
        out += `<code style="${STYLES.code}">${text.slice(i + 1, end)}</code>`;
        i = end + 1;
        continue;
      }
      none.code = true;
    } else if (ch === "*" && text[i + 1] === "*" && !none.bold) {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        out += `<strong>${inlineHtml(text.slice(i + 2, end), links)}</strong>`;
        i = end + 2;
        continue;
      }
      if (end === -1) none.bold = true;
    } else if (
      ch === "_" &&
      !none.italic &&
      !isWordChar(text[i - 1]) &&
      !isSpace(text[i + 1]) &&
      text[i + 1] !== "_"
    ) {
      const end = italicClose(text, i + 1);
      if (end !== -1) {
        out += `<em>${inlineHtml(text.slice(i + 1, end), links)}</em>`;
        i = end + 1;
        continue;
      }
      none.italic = true;
    } else if (ch === "h" && text.startsWith("https://", i) && !isWordChar(text[i - 1])) {
      const end = tokenEnd(text, i);
      const token = text.slice(i, end);
      const url = trimPunctuation(token);
      out +=
        links.has(url) && PR_URL.test(url)
          ? `<a href="${url}" style="${STYLES.a}">${url}</a>${token.slice(url.length)}`
          : token;
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const SEPARATOR_ROW = /^[\s:|-]+$/;

function isTableRow(line: string | undefined): boolean {
  return line?.trim().startsWith("|") === true;
}

function isSeparator(line: string | undefined): boolean {
  const t = line?.trim() ?? "";
  return t.startsWith("|") && t.includes("-") && SEPARATOR_ROW.test(t);
}

function cells(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  return t.split("|").map((c) => c.trim());
}

function headingLevel(line: string): number {
  let level = 0;
  while (level < 6 && line[level] === "#") level += 1;
  return level > 0 && line[level] === " " ? level : 0;
}

function bulletText(line: string): string | undefined {
  return line.startsWith("- ") || line.startsWith("* ") || line.startsWith("+ ")
    ? line.slice(2).trim()
    : undefined;
}

const isRule = (line: string): boolean => line === "---" || line === "***" || line === "___";

/** True when `line` starts a block other than a paragraph. */
function startsBlock(lines: readonly string[], at: number): boolean {
  const t = (lines[at] ?? "").trim();
  return (
    t === "" ||
    t.startsWith("```") ||
    headingLevel(t) > 0 ||
    isRule(t) ||
    bulletText(t) !== undefined ||
    (isTableRow(t) && isSeparator(lines[at + 1]))
  );
}

/**
 * The report's Markdown as HTML (block elements with inline styles, no wrapper). `links` are the
 * only URLs that become links, and only when they are GitHub pull request URLs.
 */
export function markdownToHtml(markdown: string, links: ReadonlySet<string> = new Set()): string {
  const lines = escapeHtml(markdown.replaceAll("\r\n", "\n")).split("\n");
  const inline = (text: string): string => inlineHtml(text, links);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = (lines[i] ?? "").trim();
    if (line === "") {
      i += 1;
    } else if (line.startsWith("```")) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        body.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      out.push(`<pre style="${STYLES.pre}"><code>${body.join("\n")}</code></pre>`);
    } else if (headingLevel(line) > 0) {
      const level = Math.min(headingLevel(line), 3);
      const tag = `h${String(level)}` as "h1" | "h2" | "h3";
      out.push(
        `<${tag} style="${STYLES[tag]}">${inline(line.slice(headingLevel(line) + 1).trim())}</${tag}>`,
      );
      i += 1;
    } else if (isRule(line)) {
      out.push(`<hr style="${STYLES.hr}">`);
      i += 1;
    } else if (isTableRow(line) && isSeparator(lines[i + 1])) {
      const head = cells(line);
      const rows: string[] = [];
      i += 2;
      while (i < lines.length && isTableRow(lines[i])) {
        const row = cells(lines[i] ?? "");
        rows.push(
          `<tr>${head.map((_, c) => `<td style="${STYLES.td}">${inline(row[c] ?? "")}</td>`).join("")}</tr>`,
        );
        i += 1;
      }
      out.push(
        `<table cellpadding="0" cellspacing="0" style="${STYLES.table}"><thead><tr>${head
          .map((h) => `<th style="${STYLES.th}">${inline(h)}</th>`)
          .join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`,
      );
    } else if (bulletText(line) !== undefined) {
      const items: string[] = [];
      while (i < lines.length && bulletText((lines[i] ?? "").trim()) !== undefined) {
        items.push(
          `<li style="${STYLES.li}">${inline(bulletText((lines[i] ?? "").trim()) ?? "")}</li>`,
        );
        i += 1;
      }
      out.push(`<ul style="${STYLES.ul}">${items.join("")}</ul>`);
    } else {
      const para: string[] = [];
      do {
        para.push(inline((lines[i] ?? "").trim()));
        i += 1;
      } while (i < lines.length && !startsBlock(lines, i));
      out.push(`<p style="${STYLES.p}">${para.join("<br>")}</p>`);
    }
  }
  return out.join("\n");
}
