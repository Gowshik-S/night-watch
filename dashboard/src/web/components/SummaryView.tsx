import type { MorningSummary } from "../../state/morning.js";
import type { NightSummary } from "../../state/summary.js";
import type { NightCounters, ReportSavings } from "../../state/types.js";
import { MorningNeedsYou, MorningPanel } from "./MorningPanel.js";

const COUNTER_LABELS: readonly (readonly [keyof NightCounters, string])[] = [
  ["incidents", "Incidents"],
  ["decisions", "Decisions"],
  // Only slow_down and trap actions that took effect; a decision to watch changes nothing.
  ["actionsApplied", "Limits applied"],
  ["watchDecisions", "Watched only"],
  ["limitsExpired", "Limits expired"],
  // One per trap set (a visitor trapped twice counts twice); the report counts distinct visitors.
  ["trapsSet", "Traps set"],
  // Requests, not events: one decoy_hit event covers a batch of hits.
  ["decoyHits", "Decoy page hits"],
  ["decoyKeyUses", "Decoy key uses"],
  ["fixesRequested", "Fixes requested"],
  ["prsOpened", "Pull requests"],
  ["modelCalls", "Model calls"],
  ["crashes", "Crashes survived"],
  // The SSH watch: incidents at the decoy SSH server, logins to it, blocks and lockdowns applied.
  ["sshIncidents", "SSH incidents"],
  ["sshIntrusions", "SSH intrusions"],
  ["sshBlocks", "SSH blocks"],
  ["sshLockdowns", "SSH lockdowns"],
];

const time = (ms: number | null): string =>
  ms === null ? "-" : `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const savedLine = (savings: ReportSavings): string =>
  `Saved (estimate): ${String(savings.blockedRequests)} blocked and ${String(savings.trappedRequests)} trapped requests`;

/**
 * The morning report page: the night's counts, fixes and the things that need a person. Once the
 * Reporter has written its summary.json, its needs-you list, fixes and savings replace the counts
 * the screen made from the events.
 */
export function SummaryView({
  summary,
  morning = null,
}: {
  readonly summary: NightSummary;
  readonly morning?: MorningSummary | null;
}) {
  const { counters, verdicts } = summary;
  const savings = morning === null ? (summary.report?.savings ?? null) : null;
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
          {savings === null ? null : <p>{savedLine(savings)}</p>}
        </section>
        <section className="panel">
          <h2>Needs you</h2>
          {morning !== null ? (
            <MorningNeedsYou morning={morning} />
          ) : summary.needsYou.length === 0 ? (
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
      {morning === null ? null : <MorningPanel morning={morning} />}
      <section className="panel">
        <h2>Fixes</h2>
        {morning !== null ? (
          morning.fixes.length === 0 ? (
            <p className="empty">No fixes tonight.</p>
          ) : (
            <ul className="plain">
              {morning.fixes.map((fix) => (
                <li key={fix.incident_id}>
                  Incident {fix.incident_id}: {fix.status.replaceAll("_", " ")}
                  {fix.pull_request === null ? "" : `, ${fix.pull_request}`}
                </li>
              ))}
            </ul>
          )
        ) : summary.fixes.length === 0 ? (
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
