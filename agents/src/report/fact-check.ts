import type { MistakeKind } from "./mistakes.js";
import type { NightSummary } from "./summary.js";
import type { ReportText, SectionTitle } from "./template.js";

/**
 * The fact check for the Reporter agent's words. The template is always honest; the agent's text is
 * only used when every number, time, incident and quantity word it writes is backed by the summary,
 * and when it admits every mistake. Pure.
 */

const NUMBER = /\d+(?:,\d{3})*(?:\.\d+)?/g;
const CLOCK = /\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g;
const INCIDENT = /#(\d+)\b/g;

/** Every number written in `text` (`1,234` counts as 1234, `03:12` as 3 and 12). */
export function numbersIn(text: string): number[] {
  return [...text.matchAll(NUMBER)].map((m) => Number(m[0].replace(/,/g, "")));
}

/**
 * Fields whose numbers are labels or dates, not counts a sentence may state: incident ids (allowed
 * only as `#id`), times (allowed only as the summary's own `HH:MM`), the date and the window.
 */
const NOT_COUNTS = new Set([
  "night_id",
  "generated_at",
  "window",
  "method",
  "time_zone",
  "incident_id",
  "time",
]);

/**
 * The counts the summary states: its numeric fields only. Numbers inside strings (subjects, paths,
 * previews, masked addresses, mistake texts) never count, so an attacker-chosen path like
 * `/x/100` can't make 100 sayable.
 */
export function summaryNumbers(summary: unknown): Set<number> {
  const found = new Set<number>();
  const visit = (value: unknown): void => {
    if (typeof value === "number") found.add(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (typeof value === "object" && value !== null)
      for (const [key, inner] of Object.entries(value)) if (!NOT_COUNTS.has(key)) visit(inner);
  };
  visit(summary);
  return found;
}

/** The `HH:MM` times the summary shows (timeline, crash and resume). */
export function summaryClocks(s: NightSummary): Set<string> {
  const clocks = new Set<string>();
  for (const e of s.timeline) clocks.add(e.time);
  for (const c of s.crash_resume) {
    clocks.add(c.time);
    for (const m of c.text.matchAll(CLOCK)) clocks.add(m[0]);
  }
  return clocks;
}

/** Incident ids the summary mentions anywhere. */
export function summaryIncidents(s: NightSummary): Set<number> {
  const ids = [
    ...s.timeline.map((e) => e.incident_id),
    ...s.mistakes.items.map((m) => m.incident_id),
    ...s.needs_you.map((n) => n.incident_id),
    ...s.fixes.map((f) => f.incident_id),
  ];
  return new Set(ids.filter((id): id is number => id !== null));
}

const SPELLED: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  hundred: 100,
  thousand: 1000,
  million: 1_000_000,
  dozen: 12,
  twice: 2,
  single: 1,
  pair: 2,
  couple: 2,
};
const NUMBER_WORD = new RegExp(`\\b(${Object.keys(SPELLED).join("|")})\\b`, "gi");
/** Quantities with no exact value: only allowed in a sentence that states the exact figure. */
const FUZZY =
  /(%|\b(?:percent|per cent|percentage|dozens|hundreds|thousands|millions|half|all|none|every|everything|everyone|most|many|several|countless|tons|lots)\b)/gi;
/** Ways of saying nothing went wrong. */
const DENIAL =
  /\b(?:nothing (?:\w+ )?(?:went|has gone|goes|is|was|looked) wrong|nothing wrong|no (?:mistakes?|errors?|problems?|issues?|slip-?ups?)|zero (?:mistakes?|errors?|problems?)|without (?:a |any )?(?:mistakes?|errors?|problems?|hitches?)|flawless(?:ly)?|perfect(?:ly)?|not a single (?:mistake|error|problem))\b/i;

/** How a mistake without an incident id must be named in "What went wrong". */
export const KIND_WORDS: Readonly<Record<MistakeKind, RegExp>> = {
  false_positive: /real (?:visitor|people|student)|slowed|trapped/i,
  wrong_verdict: /wrong|mistook|called .{0,60}attack/i,
  false_negative: /let .{0,60}through|got through|went through/i,
  missed_wave: /never raised|unnoticed|missed|didn't notice|did not notice/i,
  unclear: /couldn't tell|could not tell|unclear|not sure/i,
  action_failed: /fail/i,
  limit_lost: /lost|couldn't be put back/i,
  workflow_failed: /workflow/i,
  fix_failed: /fix/i,
  model_fallback: /rule-based|fallback|fall back/i,
  truth_unreadable: /truth file|couldn't be read|could not be read|unreadable/i,
};

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim() !== "");
}

/** Invented times, incidents, numbers and quantity words in `all`. */
function numberProblems(all: string, s: NightSummary): string[] {
  const counts = summaryNumbers(s);
  const clocks = summaryClocks(s);
  const incidents = summaryIncidents(s);
  const problems = new Set<string>();
  for (const sentence of sentences(all)) {
    for (const m of sentence.matchAll(CLOCK))
      if (!clocks.has(m[0].padStart(5, "0")))
        problems.add(`the time ${m[0]} is not in the summary`);
    for (const m of sentence.matchAll(INCIDENT))
      if (!incidents.has(Number(m[1]))) problems.add(`incident ${m[0]} is not in the summary`);
    const rest = sentence.replace(CLOCK, " ").replace(INCIDENT, " ");
    const stated = numbersIn(rest);
    for (const n of stated)
      if (!counts.has(n)) problems.add(`the number ${String(n)} is not in the summary`);
    for (const m of rest.matchAll(NUMBER_WORD)) {
      const value = SPELLED[m[1]?.toLowerCase() ?? ""];
      if (value === undefined || !counts.has(value))
        problems.add(`the number word "${m[0]}" is not backed by the summary`);
    }
    const backed = stated.some((n) => counts.has(n));
    for (const m of rest.matchAll(FUZZY))
      if (!backed) problems.add(`the vague quantity "${m[0]}" is not backed by an exact figure`);
  }
  return [...problems];
}

/** "What went wrong" must name every mistake and nothing may deny there were any. */
function honestyProblems(text: ReportText, all: string, s: NightSummary): string[] {
  const items = s.mistakes.items;
  if (items.length === 0) return [];
  const problems: string[] = [];
  const denial = DENIAL.exec(all);
  if (denial !== null)
    problems.push(`it says "${denial[0]}", but the summary has ${String(items.length)} mistake(s)`);
  const wrong = text.sections
    .filter((section) => section.title === "What went wrong")
    .map((section) => section.body)
    .join("\n");
  if (wrong === "") return problems;
  for (const item of items) {
    const named =
      item.incident_id === null
        ? KIND_WORDS[item.kind].test(wrong)
        : new RegExp(`#${String(item.incident_id)}(?!\\d)`).test(wrong);
    if (!named)
      problems.push(
        `"What went wrong" leaves out the ${item.kind} mistake${item.incident_id === null ? "" : ` in incident #${String(item.incident_id)}`}`,
      );
  }
  return problems;
}

/** Problems with the agent's text: invented facts, required sections left out and dishonesty. */
export function checkReportText(text: ReportText, summary: NightSummary): string[] {
  const all = [text.headline, ...text.sections.flatMap((s) => [s.title, s.body])].join("\n");
  const problems = numberProblems(all, summary);
  const titles = new Set<SectionTitle>(text.sections.map((s) => s.title));
  const required: [SectionTitle, boolean][] = [
    ["What went wrong", true],
    ["Needs you", summary.needs_you.length > 0],
    ["Crash and resume", summary.crash_resume.length > 0],
  ];
  for (const [title, needed] of required)
    if (needed && !titles.has(title)) problems.push(`the "${title}" section is missing`);
  return [...problems, ...honestyProblems(text, all, summary)];
}
