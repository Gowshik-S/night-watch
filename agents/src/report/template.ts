import { z } from "zod";
import { maskAddresses, safeHeadline, safeText, stripLinks } from "./privacy.js";
import { sshLines } from "./ssh-section.js";
import type { NightSummary } from "./summary.js";

export const SECTION_TITLES = [
  "What happened",
  "What went wrong",
  "Server cost saved",
  "Needs you",
  "Crash and resume",
  "Cost of the night",
] as const;
export type SectionTitle = (typeof SECTION_TITLES)[number];

/** The report's words: a one-line summary, then sections. Both the agent and the template give this. */
export const reportTextSchema = z.strictObject({
  headline: z.string().min(1).max(240),
  sections: z
    .array(
      z.strictObject({
        title: z.enum(SECTION_TITLES),
        body: z.string().min(1).max(1200),
      }),
    )
    .min(1)
    .max(SECTION_TITLES.length),
});
export type ReportText = z.infer<typeof reportTextSchema>;

function plural(n: number, one: string, many: string): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

/** The deterministic one-line summary. */
export function templateHeadline(s: NightSummary): string {
  const f = s.headline_facts;
  if (s.totals.incidents === 0 && f.needs_you === 0) {
    const missed = s.mistakes.items.filter((item) => item.kind === "missed_wave").length;
    if (missed > 0)
      return `No incidents were raised, but I missed ${plural(missed, "attack wave", "attack waves")}.`;
    if (f.mistakes > 0)
      return `No incidents were raised, but I found ${plural(f.mistakes, "problem", "problems")}.`;
    return "A quiet night: nothing looked wrong and nothing needs you.";
  }
  const parts = [
    plural(f.attacks_stopped, "attack stopped", "attacks stopped"),
    plural(f.rushes_let_through, "real rush let through", "real rushes let through"),
    plural(f.needs_you, "thing needs you", "things need you"),
  ];
  const mood = s.totals.incidents >= 5 ? "A busy night" : "A fairly calm night";
  return `${mood}: ${parts.join(", ")}.`;
}

function bullets(lines: readonly string[]): string {
  return lines.map((line) => `- ${line}`).join("\n");
}

function whatHappened(s: NightSummary): string {
  const t = s.totals;
  const lines = [
    `${plural(t.incidents, "incident", "incidents")}: ${String(t.by_verdict.attack ?? 0)} attack, ${String(t.by_verdict.real_rush ?? 0)} real rush, ${String(t.by_verdict.unclear ?? 0)} unclear, ${String(t.by_verdict.undecided ?? 0)} undecided.`,
    `Actions: ${String(t.by_action.slow_down ?? 0)} slow down, ${String(t.by_action.trap ?? 0)} trap, ${String(t.by_action.block ?? 0)} SSH block, ${String(t.by_action.watch ?? 0)} watch, ${String(t.by_action.request_fix ?? 0)} fix request, ${String(t.by_action.escalate ?? 0)} handed to you.`,
    `${plural(t.limits_applied, "limit", "limits")} applied, ${String(t.actions_failed)} failed.`,
  ];
  if (s.trap.trapped_visitors > 0 || s.trap.logged_tries > 0) {
    const tries =
      s.trap.logged_tries > 0
        ? ` and logged ${plural(s.trap.logged_tries, "try", "tries")} (such as ${s.trap.previews.join(", ")})`
        : "";
    lines.push(`The trap held ${plural(s.trap.trapped_visitors, "visitor", "visitors")}${tries}.`);
  }
  lines.push(...sshLines(s.ssh));
  if (s.decoy_keys.retired > 0)
    lines.push(
      `Someone used a decoy key: ${plural(s.decoy_keys.retired, "decoy key was", "decoy keys were")} disabled and replaced.`,
    );
  for (const fix of s.fixes)
    lines.push(`Tirion fix for incident #${String(fix.incident_id)}: ${fix.status}.`);
  return bullets(lines);
}

function wentWrong(s: NightSummary): string {
  const basis =
    s.mistakes.basis === "truth"
      ? "Checked against what the traffic script really sent."
      : "No traffic truth file, so these are the mistakes I can see myself.";
  if (s.mistakes.items.length === 0) return `${basis}\nNothing I can find.`;
  return `${basis}\n${bullets(s.mistakes.items.map((m) => m.text))}`;
}

function costSaved(s: NightSummary): string {
  const c = s.cost_saved;
  if (c.blocked_requests === 0 && c.trapped_requests === 0)
    return "Estimate: no requests were turned away or trapped, so nothing saved.";
  const trapped =
    c.trapped_requests === 0 ? "" : ` and ${String(c.trapped_requests)} sent to the trap`;
  return `Estimate: ${String(c.blocked_requests)} requests turned away${trapped}, about ${String(c.compute_seconds)} s of server time and ${String(c.megabytes)} MB saved (worked out as ${c.method}).`;
}

function needs(s: NightSummary): string {
  if (s.needs_you.length === 0) return "Nothing. Enjoy your coffee.";
  return bullets(s.needs_you.map((n) => (n.link === null ? n.text : `${n.text} ${n.link}`)));
}

function crash(s: NightSummary): string {
  if (s.crash_resume.length === 0) return "No crashes or restarts.";
  return bullets(s.crash_resume.map((c) => `${c.time} ${s.time_zone}: ${c.text}`));
}

function costs(s: NightSummary): string {
  const c = s.costs;
  const tirion =
    c.tirion_cost_usd === null
      ? `${plural(c.tirion_runs, "Tirion run", "Tirion runs")}, no cost recorded`
      : `${plural(c.tirion_runs, "Tirion run", "Tirion runs")} costing $${String(c.tirion_cost_usd)}`;
  return `${plural(c.model_calls, "model call", "model calls")}, ${plural(c.rule_based_answers, "rule-based answer", "rule-based answers")}, ${tirion}. The Reporter's own model calls for this report are not counted.`;
}

/** The report's words written from the summary alone, with no model. */
export function templateText(s: NightSummary): ReportText {
  return {
    headline: templateHeadline(s),
    sections: [
      { title: "What happened", body: whatHappened(s) },
      { title: "What went wrong", body: wentWrong(s) },
      { title: "Server cost saved", body: costSaved(s) },
      { title: "Needs you", body: needs(s) },
      { title: "Crash and resume", body: crash(s) },
      { title: "Cost of the night", body: costs(s) },
    ],
  };
}

export const MAX_TIMELINE_ROWS = 30;

function cell(text: string): string {
  return text.replace(/\|/g, "/").replace(/\n/g, " ");
}

/** The timeline table: always from the data, never from the model. */
export function timelineTable(s: NightSummary): string {
  if (s.timeline.length === 0) return "No incidents.";
  const rows = s.timeline
    .slice(0, MAX_TIMELINE_ROWS)
    .map(
      (e) =>
        `| ${e.time} | #${String(e.incident_id)} | ${cell(e.subject)} | ${e.verdict}${e.attack_type === null ? "" : ` (${e.attack_type})`} | ${e.action} | ${cell(e.result)} |`,
    );
  const more =
    s.totals.incidents > MAX_TIMELINE_ROWS
      ? `\n\n…and ${String(s.totals.incidents - MAX_TIMELINE_ROWS)} more in summary.json.`
      : "";
  return `| Time (${s.time_zone}) | Incident | Who | Verdict | Action | Result |\n|---|---|---|---|---|---|\n${rows.join("\n")}${more}`;
}

/** Lines shown at the top of the report; a longer log shows its start and end. */
export const MAX_SHIFT_LOG_LINES = 80;

/**
 * The night-shift log (`night-shift.log`, one line per moment) as a text block. Its lines are
 * already masked and plain; backticks are removed anyway so nothing can close the block.
 */
export function nightShiftSection(lines: readonly string[], timeZone: string): string {
  const half = MAX_SHIFT_LOG_LINES / 2;
  const shown =
    lines.length <= MAX_SHIFT_LOG_LINES
      ? lines
      : [
          ...lines.slice(0, half),
          `…  ${String(lines.length - MAX_SHIFT_LOG_LINES)} more lines in night-shift.log`,
          ...lines.slice(-half),
        ];
  const body =
    shown.length === 0
      ? "(no moments recorded yet)"
      : shown.map((l) => l.replaceAll("`", "'")).join("\n");
  return `## Night-shift log (${timeZone})\n\n\`\`\`text\n${body}\n\`\`\``;
}

export interface Writer {
  readonly kind: "agent" | "template";
  /** Why the template was used, when it was. */
  readonly reason?: string;
}

/** The summary's own links (GitHub pull requests): the only links a report may contain. */
export function allowedLinks(s: NightSummary): Set<string> {
  return new Set(s.needs_you.flatMap((n) => (n.link === null ? [] : [n.link])));
}

/**
 * The whole morning report as markdown. Addresses are masked once more on the way out, the
 * headline is one plain line, and the agent's words keep no links but the summary's own.
 */
export function renderMarkdown(
  s: NightSummary,
  text: ReportText,
  writer: Writer,
  shiftLog: readonly string[] = [],
): string {
  const links = allowedLinks(s);
  const sections = SECTION_TITLES.flatMap((title) =>
    text.sections
      .filter((section) => section.title === title)
      .map((section) => `## ${title}\n\n${stripLinks(section.body.trim(), links)}`),
  );
  const by =
    writer.kind === "agent"
      ? "Written by the Reporter agent; every number it used was checked against summary.json."
      : `Written from the fixed template${writer.reason === undefined ? "" : ` (${safeText(writer.reason, 200)})`}.`;
  const body = [
    "# Good morning. Here's last night.",
    `_Night ${s.night_id} (${s.window.local_start} to ${s.window.local_end} ${s.time_zone})._`,
    nightShiftSection(shiftLog, s.time_zone),
    `**${safeHeadline(text.headline)}**`,
    ...sections,
    `## Timeline\n\n${timelineTable(s)}`,
    `---\n${by} Server cost saved is an estimate. Addresses are masked.`,
  ].join("\n\n");
  return `${maskAddresses(body)}\n`;
}
