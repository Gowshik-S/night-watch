/** Small immutable updates the event handlers share. Every function returns a new state. */
import type {
  DashboardState,
  FixView,
  IncidentView,
  LimitView,
  NightCounters,
  NodeId,
  NodeStatus,
  NodeStatuses,
  WireEvent,
} from "./types.js";

export const IDLE_NODES: NodeStatuses = {
  sentinel: "idle",
  analyst: "idle",
  commander: "idle",
  responder: "idle",
  fixer: "idle",
  judge: "idle",
  pr: "idle",
  reporter: "idle",
};

export const ZERO_COUNTERS: NightCounters = {
  events: 0,
  incidents: 0,
  decisions: 0,
  actionsApplied: 0,
  watchDecisions: 0,
  actionsFailed: 0,
  limitsExpired: 0,
  trapsSet: 0,
  decoyHits: 0,
  decoyKeyUses: 0,
  decoyKeyRotations: 0,
  fixesRequested: 0,
  fixesFailed: 0,
  prsOpened: 0,
  modelCalls: 0,
  workflowFailures: 0,
  escalations: 0,
  processStarts: 0,
  crashes: 0,
  resumes: 0,
  reportsWritten: 0,
  sshIncidents: 0,
  sshIntrusions: 0,
  sshBlocks: 0,
  sshLockdowns: 0,
};

export function initialState(): DashboardState {
  return {
    lastEventId: 0,
    firstEventMs: null,
    lastEventMs: null,
    currentIncidentId: null,
    latestFixIncidentId: null,
    incidents: {},
    limits: {},
    crash: null,
    reporter: "idle",
    report: null,
    counters: ZERO_COUNTERS,
    activity: [],
    other: [],
    traffic: [],
    trafficCursor: 0,
  };
}

export function newIncident(id: number, atMs: number): IncidentView {
  return {
    id,
    subjectKind: null,
    subject: null,
    triggers: [],
    revision: 1,
    status: "open",
    verdict: null,
    confidence: null,
    attackType: null,
    evidence: null,
    proposedAction: null,
    finalAction: null,
    finalDurationSeconds: null,
    policyRules: [],
    reason: null,
    notes: null,
    openedAtMs: atMs,
    firstSeenMs: null,
    windowMs: null,
    lastSeenMs: null,
    lastEventMs: atMs,
    closedAtMs: null,
    nodes: IDLE_NODES,
    fix: null,
  };
}

/** Changes the event's incident (creating a placeholder if its opening event is not in view). */
export function withIncident(
  state: DashboardState,
  event: WireEvent,
  change: (incident: IncidentView) => IncidentView,
): DashboardState {
  const id = event.incidentId;
  if (id === null) return state;
  const current = state.incidents[id] ?? newIncident(id, event.createdAtMs);
  const changed = change({ ...current, lastEventMs: event.createdAtMs });
  return { ...state, incidents: { ...state.incidents, [id]: changed } };
}

export function setNodes(
  incident: IncidentView,
  nodes: Partial<Record<NodeId, NodeStatus>>,
): IncidentView {
  return { ...incident, nodes: { ...incident.nodes, ...nodes } };
}

/** Marks whichever node is active as failed (a workflow failure names no step). */
export function failActive(incident: IncidentView): IncidentView {
  const nodes = { ...incident.nodes };
  for (const [id, status] of Object.entries(nodes) as [NodeId, NodeStatus][]) {
    if (status === "active") nodes[id] = "failed";
  }
  return { ...incident, nodes };
}

export function count(state: DashboardState, counter: keyof NightCounters, by = 1): DashboardState {
  return { ...state, counters: { ...state.counters, [counter]: state.counters[counter] + by } };
}

export function putLimit(state: DashboardState, limit: LimitView): DashboardState {
  return { ...state, limits: { ...state.limits, [limit.key]: limit } };
}

export function removeLimit(state: DashboardState, key: string): DashboardState {
  if (!(key in state.limits)) return state;
  const limits = { ...state.limits };
  Reflect.deleteProperty(limits, key);
  return { ...state, limits };
}

export function emptyFix(incidentId: number, atMs: number): FixView {
  return {
    incidentId,
    status: "requested",
    weakness: null,
    endpoint: null,
    branch: null,
    tirionSummary: null,
    checks: [],
    sonarGate: null,
    sonarUrl: null,
    ciFailedStep: null,
    prUrl: null,
    failure: null,
    updatedAtMs: atMs,
  };
}

/** Changes the event's incident's fix and makes it the fix the Tirion panel shows. */
export function withFix(
  state: DashboardState,
  event: WireEvent,
  change: (fix: FixView, incident: IncidentView) => IncidentView,
): DashboardState {
  if (event.incidentId === null) return state;
  const next = withIncident(state, event, (incident) =>
    change(
      {
        ...(incident.fix ?? emptyFix(incident.id, event.createdAtMs)),
        updatedAtMs: event.createdAtMs,
      },
      incident,
    ),
  );
  return { ...next, latestFixIncidentId: event.incidentId };
}
