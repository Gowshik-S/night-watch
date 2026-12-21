/** Shared pieces of the event handlers (see event-map.ts): the result type and plain-words helpers. */
import { maskText } from "./mask.js";
import { text, type Payload } from "./payload.js";
import type { DashboardState, NodeId, WireEvent } from "./types.js";

export interface Handled {
  readonly state: DashboardState;
  /** One plain-words line for the activity feed. */
  readonly text: string;
}

export const done = (state: DashboardState, line: string): Handled => ({
  state,
  text: maskText(line),
});

/**
 * Whether an action of this kind changes something in the shop (slow_down, trap), the same rule the
 * morning report uses for "limits applied". `watch`, `escalate` and `request_fix` do not.
 */
export function changesShop(kind: string | null): boolean {
  return kind !== null && SHOP_CHANGING_KINDS.includes(kind);
}

/**
 * `BLOCKING_ACTIONS` from `@night-watch/shared`, copied because this file runs in the browser and
 * the shared package's entry point also loads Node-only modules. A test keeps the two equal.
 */
export const SHOP_CHANGING_KINDS: readonly string[] = ["slow_down", "trap"];

/**
 * Which pipeline node runs each workflow step. Crash and resume events name the step of the incident
 * workflow (analyse, decide, respond, output) or the fix workflow (prepare, fix, judge, pr, sonar,
 * output); `fix_failed` names a stage (tirion, judge, sonar, pr).
 */
const STEP_NODES: Readonly<Record<string, NodeId>> = {
  sentinel: "sentinel",
  analyse: "analyst",
  analyst: "analyst",
  decide: "commander",
  commander: "commander",
  respond: "responder",
  responder: "responder",
  prepare: "fixer",
  fix: "fixer",
  fixer: "fixer",
  tirion: "fixer",
  judge: "judge",
  sonar: "judge",
  pr: "pr",
  report: "reporter",
  reporter: "reporter",
};

/** The node for a step; `output` (the last step of both workflows) depends on the workflow. */
export function stepNode(step: string | null, workflow: string | null = null): NodeId | null {
  if (step === null) return null;
  const key = step.toLowerCase();
  if (key === "output") return workflow === "fix" ? "pr" : "responder";
  return Object.hasOwn(STEP_NODES, key) ? (STEP_NODES[key] ?? null) : null;
}

const ACTION_WORDS: Readonly<Record<string, string>> = {
  watch: "watch",
  slow_down: "slow down",
  trap: "trap",
  request_fix: "request a fix",
  escalate: "escalate to a person",
  block: "block at the SSH decoy",
  ssh_block: "SSH block",
  ssh_lockdown: "SSH lockdown",
};

export function actionWords(action: string | null): string {
  if (action === null) return "act";
  return ACTION_WORDS[action] ?? action.replaceAll("_", " ");
}

/** The screen key of a limit: its action ID, or kind and target when the event has none. */
export function limitKey(event: WireEvent, data: Payload): string {
  return event.actionId ?? `${text(data, "kind") ?? "limit"}:${text(data, "target") ?? "?"}`;
}

export function targetOf(data: Payload): string {
  return maskText(text(data, "target") ?? "unknown target");
}

/** "incident" or "fix for incident", from the `workflow` field of crash and resume events. */
export function workflowLabel(data: Payload): string {
  return text(data, "workflow") === "fix" ? "fix for incident" : "incident";
}

/** Only web links are shown as links; anything else is dropped. */
export function safeUrl(value: string | null): string | null {
  return value !== null && /^https:\/\/[^\s"'<>]+$/.test(value) ? value : null;
}
