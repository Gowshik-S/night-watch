import { safeUrl } from "../../state/event-map.js";
import type { FixStatus, FixView } from "../../state/types.js";

const FIX_WORDS: Readonly<Record<FixStatus, string>> = {
  requested: "Fix requested",
  running: "Tirion is building the fix",
  checking: "Judge is checking the fix",
  pr_opened: "Pull request open for review",
  failed: "Fix failed",
};

/** The quality gate as shown: a CI failure before the scan says the gate never ran. */
function gateWords(fix: FixView): string {
  if (fix.ciFailedStep !== null)
    return `not run: CI checks failed before the SonarQube scan (${fix.ciFailedStep})`;
  return fix.sonarGate ?? "not run yet";
}

export function FixPanel({ fix }: { readonly fix: FixView | null }) {
  if (fix === null) {
    return (
      <section className="panel" aria-label="Tirion and SonarQube">
        <h2>Tirion and SonarQube</h2>
        <p className="empty">No fix needed so far.</p>
      </section>
    );
  }
  const prUrl = safeUrl(fix.prUrl);
  return (
    <section className="panel" aria-label="Tirion and SonarQube">
      <h2>
        Tirion and SonarQube{" "}
        <span className={`tag tag-${fix.status}`}>{FIX_WORDS[fix.status]}</span>
      </h2>
      <dl className="facts">
        <dt>Incident</dt>
        <dd>{fix.incidentId}</dd>
        <dt>Weak spot</dt>
        <dd>{fix.weakness ?? "-"}</dd>
        <dt>Branch</dt>
        <dd>{fix.branch ?? "-"}</dd>
        <dt>Quality gate</dt>
        <dd className={`gate gate-${fix.sonarGate ?? "none"}`}>{gateWords(fix)}</dd>
      </dl>
      {fix.checks.length === 0 ? null : (
        <ul className="checks" aria-label="Judge checks">
          {fix.checks.map((check) => (
            <li key={check.name} className={check.passed ? "check-pass" : "check-fail"}>
              <span aria-hidden="true">{check.passed ? "✓" : "✗"}</span> {check.name}
              {check.detail === null ? null : <span className="note"> {check.detail}</span>}
            </li>
          ))}
        </ul>
      )}
      {fix.failure === null ? null : <p className="override">{fix.failure}</p>}
      {prUrl === null ? null : (
        <p>
          <a href={prUrl} target="_blank" rel="noreferrer noopener">
            Open the pull request
          </a>
        </p>
      )}
    </section>
  );
}
