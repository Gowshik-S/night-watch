import type { AddressRanges, Analysis } from "@night-watch/shared";
import { escalationReason } from "../analyst/escalation.js";
import { applyPolicy } from "../commander/policy.js";
import type { SshPolicyContext } from "../commander/ssh-policy.js";
import type { PolicyThresholds, SshThresholds } from "../config/thresholds.js";
import { sshHistory } from "../db/ssh-history.js";
import { isSshSubject } from "../sentinel/ssh.js";
import { inTransaction, type Db } from "../db/database.js";
import {
  decisionKey,
  findDecisionByKey,
  recordDecision,
  type AnalysisSource,
  type Decision,
} from "../db/decisions.js";
import { appendEvent } from "../db/events.js";
import { markDecided, requireIncident } from "../db/incidents.js";
import type { Advisors } from "../models/advisors.js";
import type { Responder, RespondResult } from "../responder/responder.js";

/** What the workflow's steps need. */
export interface StepDeps {
  readonly db: Db;
  readonly advisors: Advisors;
  readonly responder: Responder;
  readonly policy: PolicyThresholds;
  readonly now: () => number;
  /** The SSH watch: its thresholds and the addresses never blocked (NW_SSH_ALLOWLIST). */
  readonly ssh?: { readonly thresholds: SshThresholds; readonly allowlist: AddressRanges };
}

/** The analyse step's result, carried in the workflow state (and its checkpoints). */
export interface Analysed {
  readonly incident_id: number;
  readonly revision: number;
  readonly analysis: Analysis;
  readonly source: AnalysisSource;
  readonly note: string | null;
}

/** Analyse: the Analyst's verdict on the incident's current numbers. Changes nothing outside. */
export async function analyseStep(deps: StepDeps, incidentId: number): Promise<Analysed> {
  const incident = requireIncident(deps.db, incidentId);
  const advice = await deps.advisors.analyse(incident.id, incident);
  return {
    incident_id: incident.id,
    revision: incident.revision,
    analysis: advice.value,
    source: advice.source,
    note: advice.note ?? null,
  };
}

/**
 * Decide: the Commander's proposal, then `applyPolicy`, recorded as one decision per incident
 * revision together with its targets (who it applies to, fixed now). If that decision already
 * exists (a re-run after a crash), it is returned unchanged and the Commander is not asked again.
 * The incident keeps what the decision saw; a decision made after the incident grew materially
 * (see analyst/escalation.ts) says so in its notes and starts the escalation cooldown.
 */
export async function decideStep(deps: StepDeps, analysed: Analysed): Promise<Decision> {
  const existing = findDecisionByKey(deps.db, decisionKey(analysed.incident_id, analysed.revision));
  if (existing !== undefined) return existing;
  const incident = requireIncident(deps.db, analysed.incident_id);
  const proposal = await deps.advisors.propose(incident.id, incident, analysed.analysis);
  const ssh: SshPolicyContext | undefined =
    deps.ssh !== undefined && isSshSubject(incident.subject)
      ? {
          ...deps.ssh,
          history: sshHistory(deps.db, incident, deps.ssh.thresholds, deps.now()),
        }
      : undefined;
  const final = applyPolicy(incident, analysed.analysis, proposal.value, deps.policy, ssh);
  const grew = escalationReason(incident, deps.policy.clearCutFloodRps);
  const notes = [
    grew === undefined ? null : `sentinel: decided again because the incident grew: ${grew}`,
    analysed.note,
    proposal.note,
  ].filter((n): n is string => n !== null && n !== undefined);
  const nowMs = deps.now();
  return inTransaction(deps.db, () => {
    const { decision, created } = recordDecision(
      deps.db,
      {
        incidentId: incident.id,
        incidentRevision: analysed.revision,
        analysis: analysed.analysis,
        analysisSource: analysed.source,
        proposal: proposal.value,
        proposalSource: proposal.source,
        finalAction: final.action,
        finalDurationSeconds: final.durationSeconds,
        policyRules: final.rules,
        reason: final.reason,
        notes: notes.join("; "),
        targets: final.targets,
      },
      nowMs,
    );
    if (created) {
      markDecided(deps.db, incident.id, analysed.revision, incident.lastSeenMs, nowMs, {
        snapshot: { triggers: incident.triggers, signals: incident.signals },
        escalated: grew !== undefined,
      });
      if (final.fix !== undefined)
        appendEvent(
          deps.db,
          {
            type: "fix_requested",
            incidentId: incident.id,
            data: {
              decision_id: decision.id,
              weakness: final.fix.weakness,
              endpoint: final.fix.endpoint,
            },
          },
          nowMs,
        );
    }
    return decision;
  });
}

/** Respond: the Responder carries out the decision (idempotent through action IDs). */
export function respondStep(deps: StepDeps, decisionId: number): Promise<RespondResult> {
  return deps.responder.respond(decisionId);
}
