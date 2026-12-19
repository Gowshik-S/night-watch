import { useEffect, useState } from "react";
import { summarize } from "../state/summary.js";
import { LiveView } from "./components/LiveView.js";
import { SummaryView } from "./components/SummaryView.js";
import { NightShiftView } from "./components/NightShiftView.js";
import {
  useDashboard,
  useNightShift,
  useNow,
  useSummary,
  type Connection,
} from "./use-dashboard.js";

type Route = "live" | "summary" | "night-shift";

const ROUTES: Readonly<Record<string, Route>> = {
  "#/summary": "summary",
  "#/night-shift": "night-shift",
};

export const routeFromHash = (hash: string): Route => ROUTES[hash] ?? "live";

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
  const remote = useSummary();
  const nightShift = useNightShift();
  // Until the server answers, the summary covers every event the screen has (`all`).
  const summary = remote?.summary ?? summarize(state, "all");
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
          <a href="#/night-shift" className={route === "night-shift" ? "current" : ""}>
            Night shift
          </a>
        </nav>
        <span className={`connection connection-${connection}`}>
          {CONNECTION_WORDS[connection]} · {state.counters.events} events
        </span>
      </header>
      <main>
        {route === "live" ? <LiveView state={state} nowMs={nowMs} /> : null}
        {route === "summary" ? <SummaryView summary={summary} morning={morning} /> : null}
        {route === "night-shift" ? <NightShiftView log={nightShift} /> : null}
      </main>
    </div>
  );
}
