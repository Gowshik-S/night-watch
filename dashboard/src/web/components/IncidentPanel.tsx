import { actionWords } from "../../state/event-map.js";
import { formatConfidence, policyOverride } from "../../state/selectors.js";
import type { IncidentView } from "../../state/types.js";

const words = (value: string | null): string => (value ?? "-").replaceAll("_", " ");

export function IncidentPanel({ incident }: { readonly incident: IncidentView | null }) {
  if (incident === null) {
    return (
      <section className="panel" aria-label="Current incident">
        <h2>Current incident</h2>
        <p className="empty">All quiet. No incident yet.</p>
      </section>
    );
  }
  const override = policyOverride(incident);
  return (
    <section className="panel" aria-label="Current incident">
      <h2>
        Incident {incident.id} <span className="tag">{words(incident.status)}</span>
      </h2>
      <dl className="facts">
        <dt>Who</dt>
        <dd>
          {incident.subject ?? "-"}{" "}
          {incident.subjectKind === null ? "" : `(${incident.subjectKind})`}
        </dd>
        <dt>Signals</dt>
        <dd>{incident.triggers.length === 0 ? "-" : incident.triggers.map(words).join(", ")}</dd>
        <dt>Verdict</dt>
        <dd className={`verdict verdict-${incident.verdict ?? "none"}`}>
          {words(incident.verdict)}
          {incident.attackType === null ? "" : ` (${words(incident.attackType)})`}
        </dd>
        <dt>Confidence</dt>
        <dd>{formatConfidence(incident.confidence)}</dd>
        <dt>Action</dt>
        <dd>
          {incident.finalAction === null ? "-" : actionWords(incident.finalAction)}
          {incident.finalDurationSeconds !== null && incident.finalDurationSeconds > 0
            ? ` for ${String(Math.round(incident.finalDurationSeconds / 60))} min`
            : ""}
        </dd>
      </dl>
      {incident.evidence === null ? null : <p className="evidence">{incident.evidence}</p>}
      {override === null ? null : <p className="override">{override}</p>}
      {incident.notes === null ? null : <p className="note">{incident.notes}</p>}
    </section>
  );
}
