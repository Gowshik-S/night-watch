import type { NightShiftResponse } from "../../state/wire.js";

/**
 * The agents' night-shift log (`runs/<night-id>/night-shift.log`), one line per moment, as written:
 * read only, already masked by the agents and masked again by the API.
 */
export function NightShiftView({ log }: { readonly log: NightShiftResponse | null }) {
  return (
    <section className="panel" aria-label="Night-shift log">
      <h2>Night-shift log{log === null ? "" : ` · night ${log.nightId}`}</h2>
      {log === null || log.lines.length === 0 ? (
        <p className="empty">No moments written yet.</p>
      ) : (
        <>
          {log.truncated ? <p className="note">Older lines are in the file.</p> : null}
          <pre className="shift-log">{log.lines.join("\n")}</pre>
        </>
      )}
    </section>
  );
}
