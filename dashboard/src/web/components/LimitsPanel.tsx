import { actionWords } from "../../state/event-map.js";
import { formatCountdown } from "../../state/selectors.js";
import type { LimitView } from "../../state/types.js";

/** Limits and traps with live countdowns; each one leaves the list when it expires. */
export function LimitsPanel({
  limits,
  nowMs,
}: {
  readonly limits: readonly LimitView[];
  readonly nowMs: number;
}) {
  return (
    <section className="panel" aria-label="Active limits">
      <h2>Active limits and traps</h2>
      {limits.length === 0 ? (
        <p className="empty">Nothing is limited right now.</p>
      ) : (
        <ul className="limits">
          {limits.map((limit) => (
            <li key={limit.key} className={`limit limit-${limit.status}`}>
              <span className="limit-kind">{actionWords(limit.kind)}</span>
              <span className="limit-target">{limit.target}</span>
              <span className="countdown" aria-label="expires in">
                {formatCountdown(limit.expiresAtMs - nowMs)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
