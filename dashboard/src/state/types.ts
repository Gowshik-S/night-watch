/** Screen state types. Everything here is plain data, so a state can be compared and serialized. */

/** One row of the append-only `events` table, as the read-only API sends it to the browser. */
export interface WireEvent {
  readonly id: number;
  readonly type: string;
  readonly incidentId: number | null;
  readonly actionId: string | null;
  readonly data: Readonly<Record<string, unknown>>;
  readonly createdAtMs: number;
}

export const NODE_IDS = [
  "sentinel",
  "analyst",
  "commander",
  "responder",
  "fixer",
  "judge",
  "pr",
  "reporter",
] as const;
export type NodeId = (typeof NODE_IDS)[number];

export type NodeStatus = "idle" | "active" | "done" | "failed";
export type NodeStatuses = Readonly<Record<NodeId, NodeStatus>>;

export interface JudgeCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string | null;
}

export type FixStatus = "requested" | "running" | "checking" | "pr_opened" | "failed";
export type GateStatus = "passed" | "failed" | "pending";

export interface FixView {
  readonly incidentId: number;
  readonly status: FixStatus;
  readonly weakness: string | null;
  readonly endpoint: string | null;
  readonly branch: string | null;
  readonly tirionSummary: string | null;
  readonly checks: readonly JudgeCheck[];
  readonly sonarGate: GateStatus | null;
  readonly sonarUrl: string | null;
  readonly prUrl: string | null;
  readonly failure: string | null;
  readonly updatedAtMs: number;
}

export interface IncidentView {
  readonly id: number;
  readonly subjectKind: string | null;
  /** Visitor ID or address, already masked (an address never shows its last octet). */
  readonly subject: string | null;
  readonly triggers: readonly string[];
  readonly revision: number;
  readonly status: string;
  readonly verdict: string | null;
  readonly confidence: number | null;
  readonly attackType: string | null;
  readonly evidence: string | null;
  readonly proposedAction: string | null;
  readonly finalAction: string | null;
  readonly finalDurationSeconds: number | null;
  readonly policyRules: readonly string[];
  readonly reason: string | null;
  readonly notes: string | null;
  readonly openedAtMs: number;
  /** Log time of the first evidence (Sentinel's clock), when known. */
  readonly firstSeenMs: number | null;
  readonly lastEventMs: number;
  readonly closedAtMs: number | null;
  readonly nodes: NodeStatuses;
  readonly fix: FixView | null;
}

/** An applied limit or trap. It leaves the screen at `expiresAtMs`, even before its expiry event. */
export interface LimitView {
  readonly key: string;
  readonly kind: string;
  readonly target: string;
  readonly incidentId: number | null;
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
  readonly status: "starting" | "active";
}

export interface CrashMarker {
  readonly phase: "stopped" | "resumed";
  readonly step: string | null;
  readonly stepIndex: number | null;
  readonly totalSteps: number | null;
  readonly incidentId: number | null;
  readonly stoppedAtMs: number;
  readonly resumedAtMs: number | null;
}

/** The Reporter's estimate of what limits and traps saved (NightSummary.cost_saved). */
export interface ReportSavings {
  readonly blockedRequests: number;
  readonly trappedRequests: number;
  readonly computeSeconds: number | null;
  readonly megabytes: number | null;
}

export interface ReportView {
  readonly nightId: string | null;
  readonly path: string | null;
  readonly writtenAtMs: number;
  /** Who wrote the text: the Reporter agent or the fixed template. */
  readonly writer: string | null;
  readonly delivered: boolean | null;
  readonly channel: string | null;
  readonly savings: ReportSavings | null;
}

export interface ActivityItem {
  readonly id: number;
  readonly atMs: number;
  readonly type: string;
  readonly text: string;
  readonly incidentId: number | null;
}

export interface NightCounters {
  readonly events: number;
  readonly incidents: number;
  readonly decisions: number;
  readonly actionsApplied: number;
  readonly actionsFailed: number;
  readonly limitsExpired: number;
  readonly trapsSet: number;
  readonly decoyHits: number;
  readonly decoyKeyRotations: number;
  readonly fixesRequested: number;
  readonly fixesFailed: number;
  readonly prsOpened: number;
  readonly modelCalls: number;
  readonly workflowFailures: number;
  readonly escalations: number;
  readonly processStarts: number;
  readonly crashes: number;
  readonly resumes: number;
  readonly reportsWritten: number;
}

/** Requests per second for one second of log time. */
export interface TrafficPoint {
  readonly atMs: number;
  readonly requests: number;
}

export interface DashboardState {
  /** Highest event ID applied; older or repeated events are ignored, so replays are safe. */
  readonly lastEventId: number;
  readonly firstEventMs: number | null;
  readonly lastEventMs: number | null;
  readonly currentIncidentId: number | null;
  readonly latestFixIncidentId: number | null;
  readonly incidents: Readonly<Record<number, IncidentView>>;
  readonly limits: Readonly<Record<string, LimitView>>;
  readonly crash: CrashMarker | null;
  readonly reporter: NodeStatus;
  readonly report: ReportView | null;
  readonly counters: NightCounters;
  readonly activity: readonly ActivityItem[];
  /** Events of a kind the dashboard does not know (yet), or with a payload it cannot read. */
  readonly other: readonly ActivityItem[];
  readonly traffic: readonly TrafficPoint[];
  /** Highest `traffic_windows` row ID merged into `traffic`. */
  readonly trafficCursor: number;
}
