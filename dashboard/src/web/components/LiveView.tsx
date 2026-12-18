import {
  activeLimits,
  crashBanner,
  currentFix,
  currentIncident,
  pipelineStatuses,
  waveSpans,
} from "../../state/selectors.js";
import type { DashboardState } from "../../state/types.js";
import { ActivityFeed } from "./ActivityFeed.js";
import { CrashBanner } from "./CrashBanner.js";
import { FixPanel } from "./FixPanel.js";
import { IncidentPanel } from "./IncidentPanel.js";
import { LimitsPanel } from "./LimitsPanel.js";
import { PipelineGraph } from "./PipelineGraph.js";
import { TrafficChart } from "./TrafficChart.js";

/** The live screen. Everything here is derived from the state; nothing changes anything. */
export function LiveView({
  state,
  nowMs,
}: {
  readonly state: DashboardState;
  readonly nowMs: number;
}) {
  return (
    <div className="live">
      <CrashBanner banner={crashBanner(state)} />
      <section className="panel wide">
        <h2>Pipeline</h2>
        <PipelineGraph statuses={pipelineStatuses(state)} />
      </section>
      <section className="panel wide">
        <h2>Live traffic (requests per second)</h2>
        <TrafficChart traffic={state.traffic} waves={waveSpans(state)} />
      </section>
      <div className="grid-3">
        <IncidentPanel incident={currentIncident(state)} />
        <LimitsPanel limits={activeLimits(state, nowMs)} nowMs={nowMs} />
        <FixPanel fix={currentFix(state)} />
      </div>
      <div className="grid-2">
        <ActivityFeed title="Activity" items={state.activity} empty="Waiting for events." />
        <ActivityFeed title="Other activity" items={state.other} empty="Nothing unusual." />
      </div>
    </div>
  );
}
