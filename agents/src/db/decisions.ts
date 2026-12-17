import {
  ATTACK_TYPES,
  COMMANDER_ACTIONS,
  VERDICTS,
  type Analysis,
  type CommanderAction,
  type Proposal,
} from "@night-watch/shared";
import { z } from "zod";
import { inTransaction, type Db } from "./database.js";
import { appendEvent } from "./events.js";

export const DECISION_SOURCES = ["model", "rules"] as const;
export type DecisionSource = (typeof DECISION_SOURCES)[number];

export interface NewDecision {
  readonly incidentId: number;
  readonly incidentRevision: number;
  readonly analysis: Analysis;
  readonly analysisSource: DecisionSource;
  readonly proposal: Proposal;
  readonly proposalSource: DecisionSource;
  readonly finalAction: CommanderAction;
  readonly finalDurationSeconds: number;
  readonly policyRules: readonly string[];
  readonly reason: string;
  /** Plain-words notes, such as "model call cap reached: rule-based verdict". */
  readonly notes: string;
}

export interface Decision extends NewDecision {
  readonly id: number;
  readonly decisionKey: string;
}

const decisionRow = z.object({
  id: z.number(),
  decision_key: z.string(),
  incident_id: z.number(),
  incident_revision: z.number(),
  verdict: z.enum(VERDICTS),
  confidence: z.number(),
  attack_type: z.enum(ATTACK_TYPES).nullable(),
  analysis_evidence: z.string(),
  analysis_source: z.enum(DECISION_SOURCES),
  proposed_action: z.enum(COMMANDER_ACTIONS),
  proposed_duration_seconds: z.number(),
  proposal_reason: z.string(),
  proposal_source: z.enum(DECISION_SOURCES),
  final_action: z.enum(COMMANDER_ACTIONS),
  final_duration_seconds: z.number(),
  policy_rules: z.string(),
  reason: z.string(),
  notes: z.string(),
});

function toDecision(raw: unknown): Decision {
  const row = decisionRow.parse(raw);
  return {
    id: row.id,
    decisionKey: row.decision_key,
    incidentId: row.incident_id,
    incidentRevision: row.incident_revision,
    analysis: {
      verdict: row.verdict,
      confidence: row.confidence,
      attack_type: row.attack_type,
      evidence: row.analysis_evidence,
    },
    analysisSource: row.analysis_source,
    proposal: {
      action: row.proposed_action,
      duration_seconds: row.proposed_duration_seconds,
      reason: row.proposal_reason,
    },
    proposalSource: row.proposal_source,
    finalAction: row.final_action,
    finalDurationSeconds: row.final_duration_seconds,
    policyRules: z.array(z.string()).parse(JSON.parse(row.policy_rules)),
    reason: row.reason,
    notes: row.notes,
  };
}

/** One decision per incident revision: the key that makes the decide step safe to run twice. */
export function decisionKey(incidentId: number, revision: number): string {
  return `incident-${String(incidentId)}-rev-${String(revision)}`;
}

export function getDecision(db: Db, id: number): Decision | undefined {
  const row = db.prepare("SELECT * FROM decisions WHERE id = ?").get(id);
  return row === undefined ? undefined : toDecision(row);
}

export function requireDecision(db: Db, id: number): Decision {
  const decision = getDecision(db, id);
  if (decision === undefined) throw new Error(`decision ${String(id)} does not exist`);
  return decision;
}

export function findDecisionByKey(db: Db, key: string): Decision | undefined {
  const row = db.prepare("SELECT * FROM decisions WHERE decision_key = ?").get(key);
  return row === undefined ? undefined : toDecision(row);
}

export function listDecisions(db: Db, incidentId?: number): Decision[] {
  return db
    .prepare(
      "SELECT * FROM decisions WHERE (:incident IS NULL OR incident_id = :incident) ORDER BY id",
    )
    .all({ incident: incidentId ?? null })
    .map(toDecision);
}

/**
 * Records a decision unless one exists for the same incident revision; returns the stored one
 * either way (`created` says which). Check and insert share one transaction.
 */
export function recordDecision(
  db: Db,
  decision: NewDecision,
  nowMs: number,
): { decision: Decision; created: boolean } {
  return inTransaction(db, () => {
    const key = decisionKey(decision.incidentId, decision.incidentRevision);
    const existing = findDecisionByKey(db, key);
    if (existing !== undefined) return { decision: existing, created: false };
    const result = db
      .prepare(
        `INSERT INTO decisions (incident_id, decision_key, incident_revision, verdict, confidence, attack_type,
           analysis_evidence, analysis_source, proposed_action, proposed_duration_seconds, proposal_reason,
           proposal_source, final_action, final_duration_seconds, policy_rules, reason, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (decision_key) DO NOTHING`,
      )
      .run(
        decision.incidentId,
        key,
        decision.incidentRevision,
        decision.analysis.verdict,
        decision.analysis.confidence,
        decision.analysis.attack_type,
        decision.analysis.evidence,
        decision.analysisSource,
        decision.proposal.action,
        decision.proposal.duration_seconds,
        decision.proposal.reason,
        decision.proposalSource,
        decision.finalAction,
        decision.finalDurationSeconds,
        JSON.stringify(decision.policyRules),
        decision.reason,
        decision.notes,
        new Date(nowMs).toISOString(),
      );
    const id = Number(result.lastInsertRowid);
    appendEvent(
      db,
      {
        type: "decision_recorded",
        incidentId: decision.incidentId,
        data: {
          decision_id: id,
          verdict: decision.analysis.verdict,
          final_action: decision.finalAction,
          policy_rules: decision.policyRules,
        },
      },
      nowMs,
    );
    return { decision: { ...decision, id, decisionKey: key }, created: true };
  });
}
