import { escapeHtml } from "./mail-html.js";
import { maskAddresses } from "./privacy.js";

const EM_DASH = "\u2014";

/** Any value as page text: addresses masked, no em dashes, every HTML character escaped. */
export function html(value: string | number): string {
  return escapeHtml(maskAddresses(String(value)).replaceAll(EM_DASH, "-"));
}

/** "1 limit", "2 limits". */
export function counted(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

export interface ReasonItem {
  readonly kind: string;
  readonly incident_id: number | null;
  readonly text: string;
  readonly count?: number | undefined;
}

/** Items that say the same thing about different incidents. */
export interface ReasonGroup {
  readonly kind: string;
  /** How often it happened: the count the text starts with, or the number of items. */
  readonly count: number;
  readonly text: string;
  readonly incidents: readonly number[];
}

/** The item's own incident number inside its text (`#7`, but not the start of `#71`). */
function ownIncident(id: number): RegExp {
  return new RegExp(String.raw`incident #${String(id)}(?!\d)`, "gi");
}

/** The text with "these incidents" in place of its own incident number. */
function aboutMany(item: ReasonItem): string {
  if (item.incident_id === null) return item.text;
  const id = String(item.incident_id);
  return item.text
    .replace(`Incident #${id} was `, "These incidents were ")
    .replace(`whether incident #${id} was `, "whether these incidents were ")
    .replace(ownIncident(item.incident_id), "these incidents");
}

/** A text that starts with its own count ("14 agent answer(s) ...") without that count. */
function withoutCount(item: ReasonItem): ReasonGroup | undefined {
  const prefix = `${String(item.count)} `;
  if (item.count === undefined || !item.text.startsWith(prefix)) return undefined;
  return {
    kind: item.kind,
    count: item.count,
    text: item.text.slice(prefix.length).replaceAll("(s)", item.count === 1 ? "" : "s"),
    incidents: item.incident_id === null ? [] : [item.incident_id],
  };
}

function toGroup(items: readonly ReasonItem[], text: string): ReasonGroup | undefined {
  const [first] = items;
  if (first === undefined) return undefined;
  if (items.length === 1) {
    const own = withoutCount(first);
    if (own !== undefined) return own;
  }
  const ids = items.flatMap((item) => (item.incident_id === null ? [] : [item.incident_id]));
  return {
    kind: first.kind,
    count: items.length,
    text: items.length === 1 ? first.text : text,
    incidents: [...new Set(ids)],
  };
}

/** Groups items whose texts differ only in the incident number, in the order they first appear. */
export function groupByReason(items: readonly ReasonItem[]): ReasonGroup[] {
  const groups = new Map<string, { text: string; items: ReasonItem[] }>();
  for (const raw of items) {
    const item = { ...raw, text: raw.text.replaceAll(" (link removed)", "") };
    const text = aboutMany(item);
    const key = `${item.kind}\n${text}`;
    const group = groups.get(key) ?? { text, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()].flatMap((group) => toGroup(group.items, group.text) ?? []);
}

/** "Incident #7" or "Incidents #7, #11, #16", or nothing without numbers. */
export function incidentList(ids: readonly number[]): string {
  if (ids.length === 0) return "";
  const label = ids.length === 1 ? "Incident" : "Incidents";
  return `<p class="ids">${label} ${ids.map((id) => `#${String(id)}`).join(", ")}</p>`;
}
