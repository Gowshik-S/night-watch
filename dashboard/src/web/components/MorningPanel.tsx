import type { MorningSummary } from "../../state/morning.js";
import { safeUrl } from "../../state/event-map.js";
import { maskText } from "../../state/mask.js";

/** The SSH watch's numbers, with attacker-typed text masked again (React escapes it too). */
export function SshLines({ ssh }: { readonly ssh: NonNullable<MorningSummary["ssh"]> }) {
  const list = (items: readonly string[]): string =>
    items.length === 0 ? "none" : items.map(maskText).join(", ");
  return (
    <>
      <li>
        SSH decoy: {ssh.attempts} login attempts, {ssh.intrusions} intrusions from {ssh.intruders}{" "}
        addresses, {ssh.blocked_addresses} addresses blocked, {ssh.lockdowns} lockdowns
      </li>
      <li>SSH usernames tried most: {list(ssh.top_usernames)}</li>
      <li>Intruders typed (nothing ran): {list(ssh.intruder_commands)}</li>
      <li>Busiest SSH addresses: {list(ssh.top_addresses)}</li>
    </>
  );
}

const seconds = (value: number): string => `${value.toFixed(value < 10 ? 1 : 0)} s`;

/** The Reporter's own numbers (its summary.json), shown as written: the screen never recounts them. */
export function MorningPanel({ morning }: { readonly morning: MorningSummary }) {
  const facts = morning.headline_facts;
  const saved = morning.cost_saved;
  return (
    <section className="panel" aria-label="Morning report">
      <h2>From the morning report</h2>
      <ul className="plain">
        <li>Attacks stopped: {facts.attacks_stopped}</li>
        <li>Real rushes let through: {facts.rushes_let_through}</li>
        <li>
          Limits applied: {morning.totals.limits_applied}, actions failed:{" "}
          {morning.totals.actions_failed}
        </li>
        <li>Mistakes owned up to: {facts.mistakes}</li>
        <li>
          Saved (estimate): {saved.blocked_requests} blocked and {saved.trapped_requests} trapped
          requests, {seconds(saved.compute_seconds)} of server time, {saved.megabytes} MB
        </li>
        <li>
          Model calls: {morning.costs.model_calls}, Tirion runs: {morning.costs.tirion_runs}
          {morning.costs.tirion_cost_usd === null
            ? ""
            : ` ($${morning.costs.tirion_cost_usd.toFixed(2)})`}
        </li>
        <li>
          Trapped visitors: {morning.trap.trapped_visitors}, decoy keys: {morning.decoy_keys.total}{" "}
          ({morning.decoy_keys.retired} retired)
        </li>
        {morning.ssh === undefined ? null : <SshLines ssh={morning.ssh} />}
      </ul>
      {morning.mistakes.items.length === 0 ? null : (
        <>
          <h3>Mistakes</h3>
          <ul className="plain">
            {morning.mistakes.items.map((item) => (
              <li key={`${item.kind}-${String(item.incident_id)}-${item.text}`}>{item.text}</li>
            ))}
          </ul>
        </>
      )}
      {morning.crash_resume.length === 0 ? null : (
        <>
          <h3>Crash and resume</h3>
          <ul className="plain">
            {morning.crash_resume.map((item) => (
              <li key={`${item.time}-${item.text}`}>
                {item.time} UTC: {item.text}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** The Reporter's "needs you" list, with pull request links when they are https. */
export function MorningNeedsYou({ morning }: { readonly morning: MorningSummary }) {
  if (morning.needs_you.length === 0)
    return <p className="empty">Nothing needs you this morning.</p>;
  return (
    <ul className="plain needs-you">
      {morning.needs_you.map((item) => {
        const link = safeUrl(item.link);
        return (
          <li key={`${item.kind}-${String(item.incident_id)}-${item.text}`}>
            {item.text}
            {link === null ? null : (
              <>
                {" "}
                <a href={link} target="_blank" rel="noreferrer noopener">
                  open
                </a>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}
