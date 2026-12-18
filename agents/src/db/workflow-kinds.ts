/**
 * The two kinds of durable workflow Night Watch runs, both keyed by incident id: the incident
 * workflow (phase 4) and the fix workflow (phase 6). Each has its own checkpoint and lease tables
 * and its own journal run ids, so an incident's fix runs beside its incident workflow.
 */
export interface WorkflowKind {
  readonly name: "incident" | "fix";
  readonly checkpointTable: string;
  readonly leaseTable: string;
  /** Journal run ids are `<prefix>-<incident>-run-<n>`. */
  readonly journalPrefix: string;
  /** The workflow's steps after the input, in order: what "step X of Y" counts. */
  readonly steps: readonly string[];
}

export const INCIDENT_WORKFLOW = {
  name: "incident",
  checkpointTable: "workflow_checkpoints",
  leaseTable: "workflow_leases",
  journalPrefix: "nw-incident",
  steps: ["analyse", "decide", "respond", "output"],
} as const satisfies WorkflowKind;

/** Step ids match the dashboard's step names where it has one (fix, judge, pr, sonar). */
export const FIX_WORKFLOW = {
  name: "fix",
  checkpointTable: "fix_workflow_checkpoints",
  leaseTable: "fix_workflow_leases",
  journalPrefix: "nw-fix",
  steps: ["prepare", "fix", "judge", "pr", "sonar", "output"],
} as const satisfies WorkflowKind;
