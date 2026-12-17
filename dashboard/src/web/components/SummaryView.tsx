import type { NightSummary } from "../../state/summary.js";
import type { NightCounters } from "../../state/types.js";

const COUNTER_LABELS: readonly (readonly [keyof NightCounters, string])[] = [
  ["incidents", "Incidents"],
  ["decisions", "Decisions"],
  ["actionsApplied", "Actions applied"],
  ["limitsExpired", "Limits expired"],
  ["trapsSet", "Visitors trapped"],
  ["decoyHits", "Decoy key uses"],
  ["fixesRequested", "Fixes requested"],
  ["prsOpened", "Pull requests"],
  ["modelCalls", "Model calls"],
  ["crashes", "Crashes survived"],
];

const time = (ms: number | null): string =>
  ms === null ? "-" : `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** The morning report page: the night's counts, fixes and the things that need a person. */
export function SummaryView({ summary }: { readonly summary: NightSummary }) {
  const { counters, verdicts } = summary;
  const costSaved = summary.report?.costSavedUsd ?? null;
  return (
    <div className="summary" aria-label="Night summary">
      <header className="summary-head">
        <h2>Night of {summary.nightId}</h2>
        <p className="note">
          {time(summary.firstEventMs)} to {time(summary.lastEventMs)}
        </p>
      </header>
      <section className="panel">
        <h2>Counts</h2>
        <ul className="counters">
          {COUNTER_LABELS.map(([key, label]) => (
            <li key={key}>
              <span className="count">{counters[key]}</span>
              <span className="count-label">{label}</span>
            </li>
          ))}
        </ul>
      </section>
      <div className="grid-2">
        <section className="panel">
          <h2>Verdicts</h2>
          <ul className="plain">
            <li>Attacks: {verdicts.attack}</li>
            <li>
              Real rushes: {verdicts.real_rush} (let through: {summary.rushesLetThrough})
            </li>
            <li>Unclear: {verdicts.unclear}</li>
            <li>Not decided yet: {verdicts.undecided}</li>
            {Object.entries(summary.attackTypes).map(([type, n]) => (
              <li key={type}>
                {type.replaceAll("_", " ")}: {n}
              </li>
            ))}
          </ul>
          {costSaved === null ? null : <p>Cost saved: ${costSaved.toFixed(2)}</p>}
        </section>
        <section className="panel">
          <h2>Needs you</h2>
          {summary.needsYou.length === 0 ? (
            <p className="empty">Nothing needs you this morning.</p>
          ) : (
            <ul className="plain needs-you">
              {summary.needsYou.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          )}
        </section>
      </div>
      <section className="panel">
        <h2>Fixes</h2>
        {summary.fixes.length === 0 ? (
          <p className="empty">No fixes tonight.</p>
        ) : (
          <ul className="plain">
            {summary.fixes.map((fix) => (
              <li key={fix.incidentId}>
                Incident {fix.incidentId}: {fix.weakness ?? "weak spot"},{" "}
                {fix.status.replaceAll("_", " ")}, checks {fix.checksPassed}/{fix.checksTotal}
              </li>
            ))}
          </ul>
        )}
      </section>
      {summary.report === null ? null : (
        <p className="note">
          Report written {time(summary.report.writtenAtMs)}
          {summary.report.delivered === true ? ", delivered" : ""}
          {summary.report.delivered === false ? ", not delivered" : ""}
        </p>
      )}
    </div>
  );
}
