/** The night as a strip: one row per kind of incident, one mark per incident at its local time. */
import { clockMinutes } from "@night-watch/shared";
import type { PageIncident, PageSummary } from "./page-input.js";
import { counted, html } from "./page-text.js";

type Shape = "circle" | "diamond" | "square" | "triangle" | "pill" | "bar";

interface Kind {
  readonly id: "flood" | "scan" | "password" | "ssh" | "rush" | "other";
  readonly label: string;
  readonly many: string;
  readonly shape: Shape;
  /** Shown even with no incident of this kind. */
  readonly always: boolean;
}

const KINDS: readonly Kind[] = [
  { id: "flood", label: "Bot flood", many: "bot floods", shape: "circle", always: true },
  { id: "scan", label: "Scanner", many: "scanners", shape: "diamond", always: true },
  {
    id: "password",
    label: "Password guessing",
    many: "password guessing",
    shape: "square",
    always: true,
  },
  { id: "ssh", label: "SSH", many: "SSH", shape: "triangle", always: false },
  { id: "rush", label: "Real rush", many: "real rushes", shape: "pill", always: true },
  { id: "other", label: "Unclear or other", many: "unclear or other", shape: "bar", always: false },
];

const ATTACK_KINDS: Readonly<Record<string, Kind["id"]>> = {
  flood: "flood",
  scan: "scan",
  password_guessing: "password",
  intrusion: "ssh",
};

export function kindOf(incident: PageIncident): Kind["id"] {
  if (incident.verdict === "real_rush") return "rush";
  if (incident.subject.startsWith("ssh/")) return "ssh";
  if (incident.verdict !== "attack") return "other";
  return ATTACK_KINDS[incident.attack_type ?? ""] ?? "other";
}

const DAY = 24 * 60;
const HOUR = 60;

/**
 * Minutes on one line that does not jump at midnight: counted from 00:00 of the day the night
 * started, so a clock earlier than the night's start belongs to the next day.
 */
export function nightMinutes(time: string, nightStart: string): number {
  const minutes = clockMinutes(time) ?? 0;
  return minutes < (clockMinutes(nightStart) ?? 0) ? minutes + DAY : minutes;
}

interface Placed {
  readonly incident: PageIncident;
  readonly kind: Kind["id"];
  readonly at: number;
}

/** Every incident with its place in the night, first to last. */
export function placeIncidents(s: PageSummary): Placed[] {
  const nightStart = s.window.local_start.slice(-5);
  return s.timeline
    .map((incident) => ({
      incident,
      kind: kindOf(incident),
      at: nightMinutes(incident.time, nightStart),
    }))
    .sort((a, b) => a.at - b.at || a.incident.incident_id - b.incident.incident_id);
}

const WIDTH = 1120;
const LEFT = 210;
const RIGHT = 30;
const TOP = 14;
const ROW = 46;
const AXIS = 38;
const MAX_TICKS = 12;

interface Axis {
  readonly from: number;
  readonly to: number;
  readonly step: number;
}

/** Whole hours around the incidents, with a tick every hour or, on a long night, every few hours. */
export function axisFor(first: number, last: number): Axis {
  const from = Math.floor(first / HOUR) * HOUR;
  const to = Math.max(Math.ceil(last / HOUR) * HOUR, from + HOUR);
  return { from, to, step: Math.ceil((to - from) / HOUR / MAX_TICKS) * HOUR };
}

function xAt(minutes: number, axis: Axis): number {
  const share = (minutes - axis.from) / (axis.to - axis.from);
  return Math.round((LEFT + share * (WIDTH - LEFT - RIGHT)) * 10) / 10;
}

const SHAPES: Readonly<Record<Shape, string>> = {
  circle: '<circle r="8"/>',
  diamond: '<path d="M0-10 10 0 0 10-10 0Z"/>',
  square: '<rect x="-7.5" y="-7.5" width="15" height="15" rx="2"/>',
  triangle: '<path d="M0-9 10 8-10 8Z"/>',
  pill: '<rect x="-12" y="-7" width="24" height="14" rx="7"/>',
  bar: '<rect x="-4" y="-10" width="8" height="20" rx="2"/>',
};

const acted = (incident: PageIncident): boolean =>
  incident.action !== "watch" && incident.action !== "none";

function hourTicks(axis: Axis, bottom: number): string {
  const ticks: string[] = [];
  for (let at = axis.from; at <= axis.to; at += axis.step) {
    const x = String(xAt(at, axis));
    const hour = String((at / HOUR) % 24).padStart(2, "0");
    ticks.push(
      `<line class="${at % DAY === 0 ? "tick midnight" : "tick"}" x1="${x}" x2="${x}" y1="${String(TOP)}" y2="${String(bottom)}"/>` +
        `<text class="hour" x="${x}" y="${String(bottom + 26)}">${hour}:00</text>`,
    );
  }
  return ticks.join("");
}

function mark(placed: Placed, kind: Kind, axis: Axis, y: number): string {
  const { incident } = placed;
  const style = acted(incident) ? "" : " watched";
  const title = `#${String(incident.incident_id)} at ${incident.time}, ${kind.label}`;
  return `<g class="mark ${kind.id}${style}" transform="translate(${String(xAt(placed.at, axis))} ${String(y)})"><title>${html(title)}</title>${SHAPES[kind.shape]}</g>`;
}

interface Row {
  readonly kind: Kind;
  readonly marks: readonly Placed[];
}

function rowsFor(placed: readonly Placed[]): Row[] {
  return KINDS.map((kind) => ({ kind, marks: placed.filter((p) => p.kind === kind.id) })).filter(
    (row) => row.kind.always || row.marks.length > 0,
  );
}

function strip(rows: readonly Row[], axis: Axis, label: string): string {
  const bottom = TOP + rows.length * ROW;
  const body = rows.map(({ kind, marks }, i) => {
    const y = TOP + i * ROW + ROW / 2;
    return (
      `<text class="row" x="0" y="${String(y + 6)}">${kind.label}</text>` +
      `<line class="track" x1="${String(LEFT)}" x2="${String(WIDTH - RIGHT)}" y1="${String(y)}" y2="${String(y)}"/>` +
      marks.map((p) => mark(p, kind, axis, y)).join("")
    );
  });
  return `<svg viewBox="0 0 ${String(WIDTH)} ${String(bottom + AXIS)}" role="img" aria-label="${html(label)}">${hourTicks(axis, bottom)}${body.join("")}</svg>`;
}

function legendItem(classes: string, shape: Shape, text: string): string {
  return `<li><svg viewBox="-14 -14 28 28" aria-hidden="true"><g class="mark ${classes}">${SHAPES[shape]}</g></svg>${text}</li>`;
}

function legend(rows: readonly Row[]): string {
  const kinds = rows.map(({ kind, marks }) => {
    // A kind that was only ever watched looks the same here as its marks do in the strip.
    const onlyWatched = marks.length > 0 && !marks.some((p) => acted(p.incident));
    const classes = onlyWatched ? `${kind.id} watched` : kind.id;
    return legendItem(classes, kind.shape, `${kind.label}: ${String(marks.length)}`);
  });
  return `<ul class="legend">${kinds.join("")}${legendItem("plain", "circle", "Filled: the agents acted")}${legendItem("plain watched", "circle", "Outline: watched, no action")}</ul>`;
}

/** The whole section, or nothing on a night without incidents. */
export function timelineSection(s: PageSummary): string {
  const placed = placeIncidents(s);
  const first = placed[0];
  const last = placed.at(-1);
  if (first === undefined || last === undefined) return "";
  const rows = rowsFor(placed);
  const span = `${first.incident.time} to ${last.incident.time}, ${s.time_zone} time`;
  const counts = rows.map((r) => `${r.kind.many} ${String(r.marks.length)}`).join(", ");
  const label = `Timeline of ${counted(placed.length, "incident")} from ${span}: ${counts}.`;
  const missing =
    s.totals.incidents > placed.length
      ? ` Showing ${String(placed.length)} of ${counted(s.totals.incidents, "incident")}.`
      : "";
  return `<section class="night"><h2>The night, hour by hour</h2>
<p class="lead">First to last incident: ${html(span)}.${missing}</p>
<div class="strip"><div class="scroll" role="region" aria-label="Timeline, scrolls sideways on a small screen" tabindex="0">${strip(rows, axisFor(first.at, last.at), label)}</div>
${legend(rows)}</div></section>`;
}
