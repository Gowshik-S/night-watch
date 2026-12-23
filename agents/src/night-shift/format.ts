/**
 * The night-shift log's words: one short line per meaningful moment, `HH:MM  <agent>  <what
 * happened>` on the night's wall clock (`NW_TIMEZONE`). Built only from events (and the immutable
 * rows they point at), never from request logs. Addresses are masked, attacker-chosen text is cut
 * to a plain preview, credential-looking values are redacted, and nothing else is copied. Pure.
 */
import { localClock, redactText } from "@night-watch/shared";
import { maskAddresses, preview, safeText } from "../report/privacy.js";

/** The incident row behind an `incident_opened` event, as the line needs it. */
export interface ShiftIncident {
  readonly subjectKind: string;
  readonly triggers: readonly string[];
  readonly signals: Readonly<Record<string, unknown>>;
}

/** The decision row behind a `decision_recorded` event (decisions never change). */
export interface ShiftDecision {
  readonly verdict: string;
  readonly confidence: number;
  readonly attackType: string | null;
  /** `model`, `rules` or `model+rules_floor` (the rules' confidence was the floor). */
  readonly analysisSource?: string | undefined;
  readonly finalAction: string;
  readonly finalDurationSeconds: number;
}

/** One event, with what the line needs from the rows it points at. */
export interface ShiftEvent {
  readonly id: number;
  readonly type: string;
  readonly incidentId: number | null;
  readonly actionId: string | null;
  readonly data: Readonly<Record<string, unknown>>;
  readonly createdAtMs: number;
  readonly incident?: ShiftIncident | undefined;
  readonly decision?: ShiftDecision | undefined;
  /** For action events: the expiry the action started with (its `action_starting` event). */
  readonly expiresAtMs?: number | null | undefined;
  /** For fix events: the weak spot being fixed (`fixes.weakness`). */
  readonly weakness?: string | null | undefined;
}

/** Who a line is about. */
export type ShiftAgent =
  | "sentinel"
  | "analyst"
  | "commander"
  | "responder"
  | "fixer"
  | "judge"
  | "sonarqube"
  | "report"
  | "system";

type Moment = readonly [ShiftAgent, string];

const AGENT_WIDTH = 11;

const num = (data: Readonly<Record<string, unknown>>, key: string): number | null => {
  const value = data[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
};

const str = (data: Readonly<Record<string, unknown>>, key: string): string | null => {
  const value = data[key];
  return typeof value === "string" && value !== "" ? value : null;
};

const count = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

/** Free text from a record (a reason, an outcome): redacted, masked, plain, short. */
export function plainText(text: string, max = 60): string {
  return safeText(redactText(text), max);
}

/** A visitor id or address as a line shows it: `v-8a3a`, or a masked, plain preview. */
export function shortTarget(target: string): string {
  if (/^v-[0-9a-f]{4}/i.test(target)) return target.slice(0, 6);
  return preview(maskAddresses(target), 24);
}

/** A limit's length in words: `45 s`, `5 min`, `2 h`. */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${String(s)} s`;
  if (s % 3600 === 0) return `${String(s / 3600)} h`;
  return `${String(Math.round(s / 60))} min`;
}

const rate = (rps: number): string =>
  String(rps >= 10 ? Math.round(rps) : Math.round(rps * 10) / 10);

const WEAK_SPOT_WORDS: Readonly<Record<string, string>> = {
  login_lockout: "the login lockout",
  register_limit: "the sign-up limit",
  upload_quota: "the upload quota",
};

/** The weak spot in words (the Fixer only works on the three in `fixer/weak-spots.ts`). */
export function weakSpotWords(weakness: string | null | undefined): string {
  if (weakness === null || weakness === undefined) return "the weak spot";
  return WEAK_SPOT_WORDS[weakness] ?? plainText(weakness, 40);
}

const ATTACK_WORDS: Readonly<Record<string, string>> = {
  flood: "flood",
  scan: "scan",
  password_guessing: "password guessing",
  other: "other attack",
};

/** An SSH incident's line: counts only, never what the attacker typed. */
function sshMoment(
  triggers: ReadonlySet<string>,
  signals: Readonly<Record<string, unknown>>,
): string | undefined {
  const raw = signals.ssh;
  const ssh = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const commands = num(ssh, "command_count") ?? 0;
  if (triggers.has("ssh_intrusion"))
    return `someone logged in to the ssh decoy, ${count(commands, "command", "commands")} typed`;
  if (triggers.has("ssh_guessing"))
    return `ssh password guessing, ${count(num(ssh, "failed_logins") ?? 0, "failed login", "failed logins")}`;
  if (triggers.has("ssh_scan"))
    return `ssh scan, ${count(num(ssh, "sessions_without_login") ?? 0, "connection", "connections")} without a login`;
  return undefined;
}

function incidentOpened(e: ShiftEvent): Moment {
  const triggers = new Set(
    e.incident?.triggers ??
      (Array.isArray(e.data.triggers) ? e.data.triggers.filter((t) => typeof t === "string") : []),
  );
  const s = e.incident?.signals ?? {};
  const kind = e.incident?.subjectKind ?? str(e.data, "subject_kind") ?? "visitor";
  const visitors = num(s, "visitors") ?? 1;
  const from = kind === "address" ? `${String(visitors)} visitors on one address` : "1 visitor";
  const rps = num(s, "rps");
  const perSecond = rps === null ? "" : `, ${rate(rps)} req/s`;
  const decoyHits = num(s, "decoy_hits");
  const failed = num(s, "failed_logins");
  const ssh = sshMoment(triggers, s);
  if (ssh !== undefined) return ["sentinel", ssh];
  if (triggers.has("decoy_key_used")) return ["sentinel", `fake decoy key used by ${from}`];
  if (triggers.has("decoy_hits"))
    return [
      "sentinel",
      `scan from ${from}${decoyHits === null ? "" : `, ${count(decoyHits, "decoy hit", "decoy hits")}`}`,
    ];
  if (triggers.has("failed_logins"))
    return [
      "sentinel",
      `password guessing from ${from}${failed === null ? "" : `, ${count(failed, "failed login", "failed logins")}`}`,
    ];
  if (triggers.has("high_rate")) return ["sentinel", `flood from ${from}${perSecond}`];
  if (triggers.has("busy_address") || triggers.has("many_visitors"))
    return ["sentinel", `busy shared address, ${String(visitors)} visitors${perSecond}`];
  if (triggers.has("many_errors")) return ["sentinel", `many errors from ${from}${perSecond}`];
  return ["sentinel", `unusual traffic from ${from}${perSecond}`];
}

function verdictWords(d: ShiftDecision): string {
  const floor = d.analysisSource === "model+rules_floor" ? ", the measured numbers set it" : "";
  const sure = ` (${String(Math.round(d.confidence * 100))}% sure${floor})`;
  if (d.verdict === "attack")
    return `attack${d.attackType === null ? "" : `: ${ATTACK_WORDS[d.attackType] ?? "other attack"}`}${sure}`;
  if (d.verdict === "real_rush") return `real rush, not an attack${sure}`;
  return `unclear${sure}`;
}

function actionWords(action: string, targets: number | null, seconds: number | null): string {
  const who = targets === null ? "" : ` ${count(targets, "visitor", "visitors")}`;
  const lasting = seconds === null || seconds <= 0 ? "" : ` for ${duration(seconds)}`;
  switch (action) {
    case "slow_down":
      return `slow down${who}${lasting}`;
    case "trap":
      return `send${who} to the trap${lasting}`;
    case "watch":
      return "watch only, no limit";
    case "request_fix":
      return "ask tirion to fix the weak spot";
    case "escalate":
      return "hand it to a person";
    case "block":
      return `block the address at the ssh decoy${lasting}`;
    default:
      return plainText(action, 30);
  }
}

function decisionRecorded(e: ShiftEvent): Moment[] {
  const d = e.decision;
  const action = d?.finalAction ?? str(e.data, "final_action");
  const out: Moment[] = [];
  if (d !== undefined) out.push(["analyst", verdictWords(d)]);
  else {
    const verdict = str(e.data, "verdict");
    if (verdict !== null) out.push(["analyst", verdict.replace("_", " ")]);
  }
  if (action !== null)
    out.push([
      "commander",
      actionWords(action, num(e.data, "targets"), d?.finalDurationSeconds ?? null),
    ]);
  return out;
}

const lasting = (e: ShiftEvent): string =>
  e.expiresAtMs === null || e.expiresAtMs === undefined
    ? ""
    : ` for ${duration((e.expiresAtMs - e.createdAtMs) / 1000)}`;

function actionDone(e: ShiftEvent): Moment[] {
  const target = str(e.data, "target");
  if (target === null) return [];
  const kind = str(e.data, "kind");
  if (kind === "slow_down") return [["responder", `slowed ${shortTarget(target)}${lasting(e)}`]];
  if (kind === "trap")
    return [["responder", `sent ${shortTarget(target)} to the trap${lasting(e)}`]];
  if (kind === "ssh_block")
    return [
      ["responder", `kicked out and blocked ${shortTarget(target)} at the ssh decoy${lasting(e)}`],
    ];
  if (kind === "ssh_lockdown") return [["responder", `locked the ssh decoy down${lasting(e)}`]];
  return [];
}

const FAILED_VERBS: Readonly<Record<string, string>> = {
  slow_down: "slow down",
  trap: "trap",
  ssh_block: "block",
};

function actionFailed(e: ShiftEvent): Moment[] {
  const target = str(e.data, "target");
  const kind = str(e.data, "kind");
  if (kind === "ssh_lockdown") return [["responder", "could not lock the ssh decoy down"]];
  if (target === null || kind === null || !Object.hasOwn(FAILED_VERBS, kind)) return [];
  const verb = FAILED_VERBS[kind] ?? kind;
  return [["responder", `could not ${verb} ${shortTarget(target)}, limit not applied`]];
}

function actionExpired(e: ShiftEvent): Moment[] {
  const target = str(e.data, "target");
  if (target === null) return [];
  const kind = str(e.data, "kind");
  if (kind === "trap") return [["responder", `${shortTarget(target)} let out of the trap`]];
  if (kind === "slow_down") return [["responder", `limit on ${shortTarget(target)} expired`]];
  if (kind === "ssh_block") return [["responder", `ssh block on ${shortTarget(target)} expired`]];
  if (kind === "ssh_lockdown") return [["responder", "ssh decoy lockdown ended"]];
  return [];
}

function workflowLabel(data: Readonly<Record<string, unknown>>, incidentId: number | null) {
  const id = num(data, "incident_id") ?? incidentId;
  const incident = id === null ? "an incident" : `incident ${String(id)}`;
  return str(data, "workflow") === "fix" ? `the fix for ${incident}` : incident;
}

function stepOf(data: Readonly<Record<string, unknown>>): string | null {
  const index = num(data, "step_index");
  const total = num(data, "total_steps");
  return index === null || total === null ? null : `step ${String(index)} of ${String(total)}`;
}

function processStarted(e: ShiftEvent): Moment {
  const unfinished = (num(e.data, "unfinished") ?? 0) + (num(e.data, "unfinished_fixes") ?? 0);
  return [
    "system",
    unfinished > 0
      ? `process started, ${count(unfinished, "job", "jobs")} left unfinished`
      : "process started",
  ];
}

function stoppedDetected(e: ShiftEvent): Moment {
  const step = stepOf(e.data);
  if (num(e.data, "incident_id") === null || step === null)
    return ["system", "found the last run stopped without a clean shutdown"];
  return [
    "system",
    `found the last run stopped mid-job: ${workflowLabel(e.data, e.incidentId)} at ${step}`,
  ];
}

function resumed(e: ShiftEvent): Moment {
  const step = stepOf(e.data);
  const label = workflowLabel(e.data, e.incidentId);
  return [
    "system",
    step === null ? `picked up ${label} again` : `picked up again from ${step} (${label})`,
  ];
}

function stageAgent(stage: string | null): ShiftAgent {
  if (stage === "judge" || stage === "pr") return "judge";
  if (stage === "sonar") return "sonarqube";
  return "fixer";
}

function fixFailed(e: ShiftEvent): Moment {
  const status = str(e.data, "status") ?? "failed";
  const reason = str(e.data, "reason");
  // A skipped fix never started Tirion, so no earlier fixer line named the weak spot.
  const what = status === "skipped" ? `fix for ${weakSpotWords(e.weakness)}` : "fix";
  return [
    stageAgent(str(e.data, "stage")),
    `${what} ${plainText(status, 12)}${reason === null ? "" : `: ${plainText(reason)}`}`,
  ];
}

function tirionFinished(e: ShiftEvent): Moment {
  if (e.data.ok === true) {
    const attempt = num(e.data, "attempt");
    return [
      "fixer",
      `tirion finished a fix for ${weakSpotWords(e.weakness)}${attempt === null ? "" : ` (try ${String(attempt)})`}`,
    ];
  }
  const outcome = str(e.data, "outcome");
  return [
    "fixer",
    `tirion run ended without a fix${outcome === null ? "" : ` (${plainText(outcome.replaceAll("_", " "), 30)})`}`,
  ];
}

function judgeCheck(e: ShiftEvent): Moment[] {
  const check = str(e.data, "check");
  if (check === null || typeof e.data.passed !== "boolean") return [];
  return [["judge", `${plainText(check, 30)}: ${e.data.passed ? "passed" : "failed"}`]];
}

function sonarGate(e: ShiftEvent): Moment {
  if (e.data.configured === false) return ["sonarqube", "quality gate: not configured"];
  const ciStep = str(e.data, "ci_failed_step");
  if (ciStep !== null)
    return [
      "sonarqube",
      `quality gate: NOT RUN, CI checks failed before the scan (${plainText(ciStep, 30)})`,
    ];
  const status = str(e.data, "status") ?? "pending";
  return ["sonarqube", `quality gate: ${plainText(status, 12).toUpperCase()}`];
}

function prOpened(e: ShiftEvent): Moment[] {
  const number = num(e.data, "number");
  if (number === null) return [];
  return [["fixer", `tirion fixed ${weakSpotWords(e.weakness)} (PR #${String(number)})`]];
}

function reportDelivered(e: ShiftEvent): Moment {
  const channel = plainText(str(e.data, "channel") ?? "channel", 20);
  if (channel === "email") {
    const detail = plainText(str(e.data, "detail") ?? "", 160);
    if (e.data.ok === true)
      return [
        "report",
        detail.startsWith("emailed to ") ? `morning report ${detail}` : "morning report emailed",
      ];
    return ["report", `email failed: ${detail === "" ? "no reason given" : detail}`];
  }
  return [
    "report",
    e.data.ok === true
      ? `morning report sent (${channel})`
      : `morning report not sent (${channel})`,
  ];
}

/** Public mode: the ssh decoy saw a private or Docker gateway address, so it may miss attackers. */
function sshAddressWarning(e: ShiftEvent): Moment {
  const address = shortTarget(str(e.data, "address") ?? "?");
  const from =
    e.data.gateway === true
      ? `docker's gateway ${address}, not the client's own address`
      : `the private address ${address}`;
  return [
    "sentinel",
    `WARNING: ssh decoy connection from ${from}; the allowlist ignores it, so attackers arriving this way go unseen (fine only for drills on the server)`,
  ];
}

const one = (moment: (e: ShiftEvent) => Moment) => (e: ShiftEvent) => [moment(e)];

/** What each meaningful event says. Events not listed (audit trail, counters) get no line. */
const MOMENTS: Readonly<Record<string, (e: ShiftEvent) => readonly Moment[]>> = {
  incident_opened: one(incidentOpened),
  decision_recorded: decisionRecorded,
  action_done: actionDone,
  action_failed: actionFailed,
  action_expired: actionExpired,
  shop_restarted: one((e) => [
    "responder",
    `shop restarted, putting back ${count(num(e.data, "limits_lost") ?? 0, "lost limit", "lost limits")}`,
  ]),
  workflow_failed: one((e) => [
    "system",
    `${workflowLabel(e.data, e.incidentId)} failed after ${count(num(e.data, "attempts") ?? 1, "try", "tries")}`,
  ]),
  process_started: one(processStarted),
  process_stopped: one(() => ["system", "process stopped cleanly"]),
  process_stopped_detected: one(stoppedDetected),
  incident_resumed: one(resumed),
  workflow_step_indeterminate: one((e) => [
    "system",
    `step ${plainText(str(e.data, "step") ?? "?", 20)} was cut off mid-call; checked and running it again`,
  ]),
  fix_requested: one((e) => [
    "commander",
    `asked tirion to fix ${weakSpotWords(str(e.data, "weakness") ?? e.weakness)}`,
  ]),
  fix_started: one((e) => ["fixer", `tirion started on ${weakSpotWords(e.weakness)}`]),
  tirion_run_finished: one(tirionFinished),
  judge_check: judgeCheck,
  pr_opened: prOpened,
  sonar_gate: one(sonarGate),
  fix_failed: one(fixFailed),
  report_written: one(() => ["report", "morning report written"]),
  ssh_address_warning: one(sshAddressWarning),
  report_delivered: one(reportDelivered),
};

/** `HH:MM  agent        text`. */
export function shiftLine(ms: number, timeZone: string, agent: ShiftAgent, text: string): string {
  return `${localClock(ms, timeZone)}  ${agent.padEnd(AGENT_WIDTH)}  ${text}`;
}

/** The lines one event adds to the night-shift log (none for most audit events). */
export function formatShiftEvent(event: ShiftEvent, timeZone: string): string[] {
  const moments = Object.hasOwn(MOMENTS, event.type) ? (MOMENTS[event.type]?.(event) ?? []) : [];
  return moments.map(([agent, text]) =>
    shiftLine(event.createdAtMs, timeZone, agent, maskAddresses(text).replace(/[\r\n\t]/g, " ")),
  );
}

/** The lines of several events, in the order given (the events table's sequence order). */
export function formatShiftEvents(events: readonly ShiftEvent[], timeZone: string): string[] {
  return events.flatMap((event) => formatShiftEvent(event, timeZone));
}
