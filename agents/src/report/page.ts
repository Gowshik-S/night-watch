/**
 * The morning report as one self-contained HTML page, made to be read in 20 seconds and printed.
 * Pure: every number comes from the summary (`summary.json`) or from the notes a person added.
 */
import { zonedDateTime } from "./night.js";
import { wallTime, type PageNotes, type PageSummary } from "./page-input.js";
import { PAGE_STYLE } from "./page-style.js";
import { counted, groupByReason, html, incidentList, type ReasonGroup } from "./page-text.js";
import { timelineSection } from "./page-timeline.js";
import { sshLines } from "./ssh-section.js";
import { PR_URL } from "./views.js";

/** "21 to 22 December 2026": the local dates the night started and ended on. */
export function nightDate(s: PageSummary): string {
  const format = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" });
  return format
    .formatRange(wallTime(s.window.local_start), wallTime(s.window.local_end))
    .split("\u2013")
    .map((part) => part.trim())
    .join(" to ");
}

/** The night in one line, from the totals alone. */
export function verdictLine(s: PageSummary): string {
  const { limits_applied: limits, actions_failed: failed } = s.totals;
  const rushes = s.headline_facts.rushes_let_through;
  const line = `${counted(limits, "limit")} applied, ${String(failed)} failed. ${counted(rushes, "real rush", "real rushes")} let through.`;
  return s.crash_resume.length === 0 ? `${line} No crashes.` : line;
}

function header(s: PageSummary): string {
  return `<header><p class="brand"><span>Night Watch</span><span>Times in ${html(s.time_zone)}</span></p>
<h1>Morning report</h1>
<p class="date">Night of ${html(nightDate(s))}</p>
<p class="verdict">${html(verdictLine(s))}</p></header>
<div class="dawn"></div>`;
}

export interface FixCounts {
  readonly finished: number;
  readonly tried: number;
  readonly skipped: number;
  readonly waiting: number;
}

/** A fix is finished once its pull request is open. Skipped and still queued ones were not tried. */
export function fixCounts(s: PageSummary): FixCounts {
  const having = (status: string): number => s.fixes.filter((f) => f.status === status).length;
  const skipped = having("skipped");
  const waiting = having("queued");
  return {
    finished: having("pr_open"),
    tried: s.fixes.length - skipped - waiting,
    skipped,
    waiting,
  };
}

function bigNumber(value: string, label: string, sub: string, bad = false): string {
  return `<div><dt>${label}</dt><dd class="${bad ? "big bad" : "big"}">${value}</dd><dd class="sub">${html(sub)}</dd></div>`;
}

/** "59 attacks, 4 real rushes", without the verdicts nobody got. */
function verdictCounts(byVerdict: Readonly<Record<string, number>>): string {
  const parts: readonly (readonly [string, string, string])[] = [
    ["attack", "attack", "attacks"],
    ["real_rush", "real rush", "real rushes"],
    ["unclear", "unclear", "unclear"],
    ["undecided", "undecided", "undecided"],
  ];
  return parts
    .map(([key, one, many]) => ({ n: byVerdict[key] ?? 0, one, many }))
    .filter(({ n }) => n > 0)
    .map(({ n, one, many }) => counted(n, one, many))
    .join(", ");
}

function fixesNumber(s: PageSummary): string {
  const { finished, tried, skipped, waiting } = fixCounts(s);
  const apart = [
    skipped > 0 ? `${String(skipped)} more skipped` : "",
    waiting > 0 ? `${String(waiting)} still waiting` : "",
  ].filter((part) => part !== "");
  const value = tried === 0 ? "0" : `${String(finished)} <small>of ${String(tried)} tried</small>`;
  const label = tried === 0 ? "Fixes tried" : "Fixes finished";
  return bigNumber(value, label, apart.join(", "), finished < tried);
}

function bigNumbers(s: PageSummary): string {
  const t = s.totals;
  const seen = t.by_verdict.real_rush ?? 0;
  return `<dl class="numbers">${[
    bigNumber(String(t.incidents), "Incidents", verdictCounts(t.by_verdict)),
    bigNumber(String(t.limits_applied), "Limits applied", `${String(t.actions_failed)} failed`),
    bigNumber(
      String(s.headline_facts.rushes_let_through),
      "Real rushes let through",
      `of ${String(seen)} seen`,
    ),
    fixesNumber(s),
  ].join("")}</dl>`;
}

/** One row: how often, what, and which incidents. */
function reasonRow(group: ReasonGroup, rowClass: string, countClass: string): string {
  return `<li class="${rowClass}"><span class="${countClass}">${String(group.count)}</span><div><p class="text">${html(group.text)}</p>${incidentList(group.incidents)}</div></li>`;
}

/** The fallback to rules is the design working, not a failure: shown smaller and never in red. */
function mistakeRow(group: ReasonGroup): string {
  return group.kind === "model_fallback"
    ? reasonRow(group, "minor", "count")
    : reasonRow(group, "major", "count bad");
}

const BASIS = {
  self: "What the agents could see in their own records. The night was not checked against a list of planned traffic.",
  truth: "Checked against the list of planned traffic, plus what the agents saw themselves.",
} as const;

function restarts(s: PageSummary): string {
  if (s.crash_resume.length === 0) return "";
  const lines = s.crash_resume.map((c) => `<li>${html(c.time)} ${html(c.text)}</li>`);
  return `<div class="restarts"><h3>Crashes and restarts</h3><ul>${lines.join("")}</ul></div>`;
}

function wentWrong(s: PageSummary, corrections: number): string {
  const groups = groupByReason(s.mistakes.items);
  const list =
    groups.length === 0
      ? "<p>No mistakes on record.</p>"
      : `<ul class="reasons">${groups.map(mistakeRow).join("")}</ul>`;
  const pointer =
    corrections === 0
      ? ""
      : ` A person added ${counted(corrections, "correction")} after the run: see the box near the end.`;
  return `<section class="wrong"><h2>What went wrong</h2><p class="lead">${BASIS[s.mistakes.basis]}${pointer}</p>${list}${restarts(s)}</section>`;
}

const NEED_TITLES: Readonly<Record<string, string>> = {
  pull_request: "Pull requests to approve or close",
  fix_failed: "Weak spots still open",
  unclear: "Incidents to look at",
  escalated: "Handed to you",
  key_change: "Decoy key to check",
};

/** The pull requests of these incidents: only GitHub pull request links the summary holds. */
function pullRequests(s: PageSummary, incidents: readonly number[]): string {
  const known = [
    ...s.needs_you.map((n) => ({ id: n.incident_id, url: n.link })),
    ...s.fixes.map((f) => ({ id: f.incident_id, url: f.pull_request })),
  ];
  const links = new Map<string, number>();
  for (const { id, url } of known)
    if (id !== null && url !== null && incidents.includes(id) && PR_URL.test(url))
      links.set(url, id);
  if (links.size === 0) return "";
  const items = [...links].map(
    ([url, id]) =>
      `<li><a href="${html(url)}">Pull request ${html(url.slice(url.lastIndexOf("/") + 1))}</a> for #${String(id)}</li>`,
  );
  return `<ul class="links">${items.join("")}</ul>`;
}

function needRow(s: PageSummary, group: ReasonGroup): string {
  const title = `<h3>${NEED_TITLES[group.kind] ?? "To check"}</h3>`;
  return `<li><span class="count">${String(group.count)}</span><div>${title}<p>${html(group.text)}</p>${incidentList(group.incidents)}${pullRequests(s, group.incidents)}</div></li>`;
}

function needsYou(s: PageSummary): string {
  const groups = groupByReason(s.needs_you);
  const body =
    groups.length === 0
      ? "<p>Nothing needs you.</p>"
      : `<ul class="reasons">${groups.map((g) => needRow(s, g)).join("")}</ul>`;
  return `<section class="needs"><h2>Needs you</h2>${body}</section>`;
}

const ACTION_LABELS: Readonly<Record<string, string>> = {
  slow_down: "Slowed down",
  trap: "Sent to the trap",
  block: "Blocked at SSH",
  request_fix: "Asked for a fix",
  watch: "Only watched",
  escalate: "Handed to you",
};

function actionBars(byAction: Readonly<Record<string, number>>): string {
  const used = Object.entries(byAction)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  if (used.length === 0) return "";
  const most = Math.max(...used.map(([, n]) => n));
  const rows = used.map(
    ([action, n]) =>
      `<li><span>${html(ACTION_LABELS[action] ?? action)}</span><span class="bar" style="width:${String(Math.round((n / most) * 100))}%"></span><b>${String(n)}</b></li>`,
  );
  return `<div><h3>Last decision for each incident</h3><ul class="bars">${rows.join("")}</ul></div>`;
}

function trapFact(s: PageSummary): string[] {
  const { trapped_visitors: visitors, logged_tries: tries, previews } = s.trap;
  if (visitors === 0 && tries === 0) return [];
  const such = previews.length === 0 ? "" : `, such as ${previews.join(", ")}`;
  return [
    `The trap held ${counted(visitors, "visitor")} and logged ${counted(tries, "try", "tries")}${such}.`,
  ];
}

function facts(s: PageSummary): string {
  const c = s.costs;
  const cost = c.tirion_cost_usd === null ? "" : `, costing $${String(c.tirion_cost_usd)}`;
  const lines = [
    ...trapFact(s),
    ...(s.ssh === undefined ? [] : sshLines(s.ssh)),
    `${counted(c.model_calls, "model call")}.`,
    `${counted(c.rule_based_answers, "answer")} came from fixed rules, not a model.`,
    `${counted(c.tirion_runs, "Tirion run")} to write fixes${cost}.`,
  ];
  return `<div><h3>Behind the scenes</h3><ul class="facts">${lines.map((l) => `<li>${html(l)}</li>`).join("")}</ul></div>`;
}

function whatTheyDid(s: PageSummary): string {
  return `<section><h2>What the agents did</h2><div class="did">${actionBars(s.totals.by_action)}${facts(s)}</div></section>`;
}

function noteText(title: string, text: string): string {
  return text.trim() === "" ? "" : `<h3>${title}</h3><p>${html(text)}</p>`;
}

function notesBox(notes: PageNotes | undefined): string {
  if (notes === undefined) return "";
  const corrections =
    notes.corrections.length === 0
      ? ""
      : `<h3>Corrections</h3><ul>${notes.corrections.map((c) => `<li>${html(c)}</li>`).join("")}</ul>`;
  const body = `${noteText("What was watched", notes.watched)}${noteText("Drills", notes.drills)}${corrections}`;
  return body === ""
    ? ""
    : `<aside class="notes" aria-labelledby="notes-title"><h2 id="notes-title">Added by a person after the run</h2><p>The agents did not write or check this box.</p>${body}</aside>`;
}

function footer(s: PageSummary): string {
  const made = `${zonedDateTime(Date.parse(s.generated_at), s.time_zone)} ${s.time_zone}`;
  return `<footer><p>Made from summary.json, generated ${html(made)}. Addresses are masked.</p></footer>`;
}

/** The whole page. The policy in its head also stops a browser from loading or running anything. */
export function renderReportPage(s: PageSummary, notes?: PageNotes): string {
  const main = [
    bigNumbers(s),
    timelineSection(s),
    wentWrong(s, notes?.corrections.length ?? 0),
    needsYou(s),
    whatTheyDid(s),
    notesBox(notes),
  ].filter((part) => part !== "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Morning report, ${html(nightDate(s))} | Night Watch</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<div class="sheet">
${header(s)}
<main>
${main.join("\n")}
</main>
${footer(s)}
</div>
</body>
</html>
`;
}
