// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { T0, morningSummary, nightStory } from "../testing/fixtures.js";
import { replay } from "../state/reducer.js";
import { summarize } from "../state/summary.js";
import { App } from "./App.js";

/** Stands in for the browser's EventSource; the test drives it. */
class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((message: MessageEvent<string>) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  close(): void {
    this.closed = true;
  }
  send(data: string): void {
    this.onmessage?.(new MessageEvent("message", { data }));
  }
}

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

/** The screen only ever calls fetch with a path string. */
const fetchMock = vi.fn((url: string) => {
  if (url.startsWith("/api/traffic")) {
    return Promise.resolve(
      Response.json({ rows: [{ id: 1, windowStartMs: T0, windowMs: 1000, requests: 30 }] }),
    );
  }
  if (url.startsWith("/api/summary/")) {
    return Promise.resolve(
      Response.json({
        summary: summarize(replay(nightStory()), "2026-12-17"),
        morning: morningSummary(),
      }),
    );
  }
  if (url.startsWith("/api/night-shift/")) {
    return Promise.resolve(
      Response.json({
        night_id: "2026-12-17",
        log: { lines: ["02:14  sentinel     flood from 1 visitor, 41 req/s"], truncated: false },
      }),
    );
  }
  return Promise.resolve(new Response("{}", { status: 404 }));
});

function source(): FakeEventSource {
  const current = FakeEventSource.last;
  if (current === null) throw new Error("no stream opened");
  return current;
}

beforeEach(() => {
  FakeEventSource.last = null;
  window.location.hash = "";
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("App", () => {
  it("replays the stream into the live view, and switches to the morning report", async () => {
    render(createElement(App));
    expect(screen.getByText(/connecting/)).toBeTruthy();
    expect(source().url).toBe("/api/stream?after=0");

    act(() => {
      source().onopen?.();
      for (const event of nightStory()) source().send(JSON.stringify(event));
      source().send("not json");
    });
    await waitFor(() => {
      expect(screen.getByText(/live · 25 events/)).toBeTruthy();
    });
    expect(screen.getByRole("region", { name: "Current incident" }).textContent).toContain(
      "Incident 1",
    );
    expect(screen.getByRole("status").textContent).toContain("Picked up again");
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/traffic?after=0");
    });

    act(() => {
      source().onerror?.();
    });
    expect(screen.getByText(/reconnecting/)).toBeTruthy();

    act(() => {
      window.location.hash = "#/summary";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => {
      expect(screen.getByText("Night of 2026-12-17")).toBeTruthy();
    });
    // The server works out which night is the latest, with the agents' time zone and cutoff.
    expect(fetchMock).toHaveBeenCalledWith("/api/summary/latest");
    await waitFor(() => {
      expect(screen.getByLabelText("Morning report")).toBeTruthy();
    });

    act(() => {
      window.location.hash = "#/night-shift";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/night-shift/latest");
    await waitFor(() => {
      expect(screen.getByLabelText("Night-shift log").textContent).toContain(
        "02:14  sentinel     flood from 1 visitor, 41 req/s",
      );
    });
    expect(screen.getByText(/night 2026-12-17/)).toBeTruthy();
  });

  it("closes the stream when it goes away", () => {
    const { unmount } = render(createElement(App));
    const opened = source();
    unmount();
    expect(opened.closed).toBe(true);
  });

  it("shows the local summary while the API has none", async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error("offline")));
    window.location.hash = "#/summary";
    render(createElement(App));
    await waitFor(() => {
      expect(screen.getByText("Night of all")).toBeTruthy();
    });
  });
});
