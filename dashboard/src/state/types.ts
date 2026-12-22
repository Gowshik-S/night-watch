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
  /** The CI step that failed before the SonarQube scan, so the quality gate never ran. */
  readonly ciFailedStep: string | null;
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
  /**
   * Log time (Sentinel's clock) at which Sentinel's sliding window first crossed a threshold: the
   * end of that window, not the start of the traffic. When known.
   */
  readonly firstSeenMs: number | null;
  /** Length of Sentinel's sliding window, so the wave can start where its traffic started. */
  readonly windowMs: number | null;
  /** Log time of the latest evidence Sentinel added (only grows). */
  readonly lastSeenMs: number | null;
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
  /** Limits that took effect in the shop: slow_down and trap actions that were done. */
  readonly actionsApplied: number;
  /** Decisions to only watch (`action_recorded` with kind `watch`): nothing changed in the shop. */
  readonly watchDecisions: number;
  readonly actionsFailed: number;
  readonly limitsExpired: number;
  readonly trapsSet: number;
  /** Requests for decoy pages (`decoy_hit` hits), not the number of events. */
  readonly decoyHits: number;
  /** Requests that used the fake decoy key (`decoy_hit` key uses). */
  readonly decoyKeyUses: number;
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
  /** The SSH watch: incidents at the decoy SSH server, those with a login, blocks and lockdowns. */
  readonly sshIncidents: number;
  readonly sshIntrusions: number;
  readonly sshBlocks: number;
  readonly sshLockdowns: number;
}

/** Requests per second for one second of log time. */
export interface TrafficPoint {
  readonly atMs: number;
  /** Requests the shop served. */
  readonly requests: number;
  /** Requests the shop turned away with 429 because a limit was in force. */
  readonly limited: number;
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
