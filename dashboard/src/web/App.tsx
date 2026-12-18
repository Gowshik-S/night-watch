import { useEffect, useState } from "react";
import { summarize } from "../state/summary.js";
import { nightIdFor } from "../state/night.js";
import { LiveView } from "./components/LiveView.js";
import { SummaryView } from "./components/SummaryView.js";
import { useDashboard, useNow, useSummary, type Connection } from "./use-dashboard.js";

type Route = "live" | "summary";

const routeFromHash = (hash: string): Route => (hash === "#/summary" ? "summary" : "live");

function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => routeFromHash(window.location.hash));
  useEffect(() => {
    const onChange = (): void => {
      setRoute(routeFromHash(window.location.hash));
    };
    window.addEventListener("hashchange", onChange);
    return () => {
      window.removeEventListener("hashchange", onChange);
    };
  }, []);
  return route;
}

const CONNECTION_WORDS: Readonly<Record<Connection, string>> = {
  connecting: "connecting",
  live: "live",
  reconnecting: "reconnecting",
};

/** Read-only screen: the tabs are plain links; there is nothing to click that changes anything. */
export function App() {
  const route = useRoute();
  const { state, connection } = useDashboard();
  const nowMs = useNow();
  const remote = useSummary(state.lastEventMs);
  const summary =
    remote?.summary ??
    summarize(state, state.lastEventMs === null ? "all" : nightIdFor(state.lastEventMs));
  const morning = remote?.morning ?? null;
  return (
    <div className="app">
      <header className="top">
        <h1>Night Watch</h1>
        <nav>
          <a href="#/" className={route === "live" ? "current" : ""}>
            Live
          </a>
          <a href="#/summary" className={route === "summary" ? "current" : ""}>
            Morning report
          </a>
        </nav>
        <span className={`connection connection-${connection}`}>
          {CONNECTION_WORDS[connection]} · {state.counters.events} events
        </span>
      </header>
      <main>
        {route === "live" ? (
          <LiveView state={state} nowMs={nowMs} />
        ) : (
          <SummaryView summary={summary} morning={morning} />
        )}
      </main>
    </div>
  );
}
