// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { T0, morningSummary, nightStory } from "../testing/fixtures.js";
import { parseMorningSummary } from "../state/morning.js";
import { replay } from "../state/reducer.js";
import { activeLimits, currentFix, currentIncident } from "../state/selectors.js";
import { summarize } from "../state/summary.js";
import { applyTraffic } from "../state/traffic.js";
import { CrashBanner } from "./components/CrashBanner.js";
import { FixPanel } from "./components/FixPanel.js";
import { IncidentPanel } from "./components/IncidentPanel.js";
import { LimitsPanel } from "./components/LimitsPanel.js";
import { LiveView } from "./components/LiveView.js";
import { SummaryView } from "./components/SummaryView.js";

class NoopResizeObserver {
  observe(): void {
    // jsdom has no layout.
  }
  unobserve(): void {
    // jsdom has no layout.
  }
  disconnect(): void {
    // jsdom has no layout.
  }
}

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
});

afterEach(() => {
  cleanup();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const story = replay(nightStory());

describe("panels", () => {
  it("shows the incident's verdict, evidence, action and policy override", () => {
    render(createElement(IncidentPanel, { incident: currentIncident(story) }));
    const panel = screen.getByRole("region", { name: "Current incident" });
    expect(within(panel).getByText(/password guessing/)).toBeTruthy();
    expect(within(panel).getByText("92%")).toBeTruthy();
    expect(within(panel).getByText("slow down for 15 min")).toBeTruthy();
    expect(within(panel).getByText(/203\.0\.113\.x in 10 seconds/)).toBeTruthy();
    expect(within(panel).getByText(/policy changed it to slow down/)).toBeTruthy();
    expect(panel.textContent).not.toContain("203.0.113.101");
  });

  it("shows an empty incident panel", () => {
    render(createElement(IncidentPanel, { incident: null }));
    expect(screen.getByText("All quiet. No incident yet.")).toBeTruthy();
  });

  it("counts limits down", () => {
    const nowMs = T0 + 540_000;
    render(createElement(LimitsPanel, { limits: activeLimits(story, nowMs), nowMs }));
    expect(screen.getByText("1:00")).toBeTruthy();
    expect(screen.getByText("6:00")).toBeTruthy();
    cleanup();
    render(createElement(LimitsPanel, { limits: [], nowMs }));
    expect(screen.getByText("Nothing is limited right now.")).toBeTruthy();
  });

  it("ticks off Judge checks and links the pull request", () => {
    render(createElement(FixPanel, { fix: currentFix(story) }));
    const checks = screen.getByRole("list", { name: "Judge checks" });
    expect(within(checks).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("passed")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Open the pull request" });
    expect(link.getAttribute("href")).toBe("https://github.example/pr/7");
    cleanup();
    render(createElement(FixPanel, { fix: null }));
    expect(screen.getByText("No fix needed so far.")).toBeTruthy();
  });

  it("says the quality gate never ran when CI failed before the scan", () => {
    const fix = currentFix(story);
    if (fix === null) throw new Error("the story has a fix");
    render(
      createElement(FixPanel, { fix: { ...fix, sonarGate: "failed", ciFailedStep: "npm test" } }),
    );
    expect(
      screen.getByText("not run: CI checks failed before the SonarQube scan (npm test)"),
    ).toBeTruthy();
  });

  it("shows the crash banner", () => {
    render(
      createElement(CrashBanner, {
        banner: { tone: "stopped", title: "Stopped at step 3 (respond)", detail: "Incident 1" },
      }),
    );
    expect(screen.getByRole("status").textContent).toContain("Stopped at step 3 (respond)");
    cleanup();
    const { container } = render(createElement(CrashBanner, { banner: null }));
    expect(container.innerHTML).toBe("");
  });
});

describe("live view", () => {
  it("renders every area and has no buttons", () => {
    const state = applyTraffic(story, [
      { id: 1, windowStartMs: T0, windowMs: 1000, requests: 40, limited: 0 },
      { id: 2, windowStartMs: T0 + 1000, windowMs: 1000, requests: 60, limited: 20 },
    ]);
    const { container } = render(createElement(LiveView, { state, nowMs: T0 }));
    for (const name of [
      "Current incident",
      "Active limits",
      "Tirion and SonarQube",
      "Agent pipeline",
    ]) {
      expect(screen.getByLabelText(name)).toBeTruthy();
    }
    expect(screen.getByRole("status").textContent).toContain(
      "Picked up again from step 3 (respond) of 4",
    );
    expect(screen.getByRole("region", { name: "Other activity" }).textContent).toContain(
      "brand new kind",
    );
    expect(container.querySelectorAll("button, input, select, textarea, form")).toHaveLength(0);
  });

  it("shows an empty chart before traffic arrives", () => {
    render(createElement(LiveView, { state: replay([]), nowMs: T0 }));
    expect(screen.getByText("No traffic counted yet.")).toBeTruthy();
    expect(screen.getByText("Waiting for events.")).toBeTruthy();
  });
});

describe("summary view", () => {
  it("shows the night's counts and what needs a person", () => {
    render(createElement(SummaryView, { summary: summarize(story, "2026-12-17") }));
    expect(screen.getByText("Night of 2026-12-17")).toBeTruthy();
    expect(screen.getByText("Pull requests").previousSibling?.textContent).toBe("1");
    // Applied limits only (a slow down and a trap), watch decisions apart, requests not events.
    const count = (label: string) => screen.getByText(label).previousSibling?.textContent;
    expect(count("Limits applied")).toBe("2");
    expect(count("Watched only")).toBe("0");
    expect(count("Decoy page hits")).toBe("1");
    expect(count("Decoy key uses")).toBe("1");
    expect(screen.queryByText("Actions applied")).toBeNull();
    expect(screen.getByText("Incident 1: pull request waiting for your review")).toBeTruthy();
    expect(screen.getByText("Saved (estimate): 400 blocked and 12 trapped requests")).toBeTruthy();
    expect(screen.getByText(/checks 2\/2/)).toBeTruthy();
    expect(screen.getByText(/delivered/)).toBeTruthy();
    expect(screen.queryByLabelText("Morning report")).toBeNull();
  });

  it("shows the Reporter's own numbers once its summary.json is written", () => {
    const morning = parseMorningSummary(morningSummary());
    expect(morning).not.toBeNull();
    render(createElement(SummaryView, { summary: summarize(story, "2026-12-17"), morning }));
    const panel = screen.getByRole("region", { name: "Morning report" });
    expect(within(panel).getByText("Attacks stopped: 3")).toBeTruthy();
    expect(panel.textContent).toContain("Limits applied: 5, actions failed: 1");
    expect(panel.textContent).toContain("400 blocked and 0 trapped requests, 2.0 s");
    expect(panel.textContent).toContain("Tirion runs: 3 ($1.75)");
    expect(within(panel).getByText(/rejected\): blocks real students/)).toBeTruthy();
    expect(within(panel).getByText(/02:30 UTC: Picked up incident #2/)).toBeTruthy();
    // The Reporter's needs-you list and fixes replace the screen's own.
    expect(screen.queryByText("Incident 1: pull request waiting for your review")).toBeNull();
    const link = screen.getByRole("link", { name: "open" });
    expect(link.getAttribute("href")).toBe("https://github.com/example/night-watch/pull/7");
    expect(screen.getByText(/never reached the demo shop/)).toBeTruthy();
    expect(screen.getByText("Incident 6: rejected")).toBeTruthy();
    expect(screen.queryByText(/Saved \(estimate\): 400 blocked and 12/)).toBeNull();
  });

  it("shows the SSH watch from the morning report, masked", () => {
    const morning = parseMorningSummary({
      ...morningSummary(),
      ssh: {
        attempts: 14,
        failed_logins: 12,
        intrusions: 2,
        intruders: 1,
        blocked_addresses: 1,
        lockdowns: 0,
        top_usernames: ["root", "admin"],
        intruder_commands: ["uname -a", "ping 198.51.100.7"],
        top_addresses: ["203.0.113.9"],
      },
    });
    render(createElement(SummaryView, { summary: summarize(replay([]), "all"), morning }));
    const panel = screen.getByRole("region", { name: "Morning report" });
    expect(panel.textContent).toContain("SSH decoy: 14 login attempts, 2 intrusions from 1");
    expect(panel.textContent).toContain("SSH usernames tried most: root, admin");
    expect(panel.textContent).toContain(
      "Intruders typed (nothing ran): uname -a, ping 198.51.100.x",
    );
    expect(panel.textContent).toContain("Busiest SSH addresses: 203.0.113.x");
  });

  it("shows a quiet morning report", () => {
    const quiet = parseMorningSummary({
      ...morningSummary(),
      needs_you: [],
      fixes: [],
      mistakes: { basis: "truth", items: [] },
      crash_resume: [],
      costs: { model_calls: 0, rule_based_answers: 0, tirion_runs: 0, tirion_cost_usd: null },
    });
    render(createElement(SummaryView, { summary: summarize(replay([]), "all"), morning: quiet }));
    expect(screen.getByText("Nothing needs you this morning.")).toBeTruthy();
    expect(screen.getByText("No fixes tonight.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Mistakes" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Crash and resume" })).toBeNull();
    expect(screen.getByText("Model calls: 0, Tirion runs: 0")).toBeTruthy();
  });

  it("shows a quiet night", () => {
    render(createElement(SummaryView, { summary: summarize(replay([]), "all") }));
    expect(screen.getByText("Nothing needs you this morning.")).toBeTruthy();
    expect(screen.getByText("No fixes tonight.")).toBeTruthy();
  });
});
