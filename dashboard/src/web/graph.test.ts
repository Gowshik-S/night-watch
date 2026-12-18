// @vitest-environment jsdom
/**
 * The pipeline graph must show its boxes and arrows in a real React Flow render. jsdom has no
 * layout, so (as React Flow's own testing guide does) the test stubs ResizeObserver,
 * DOMMatrixReadOnly and element sizes.
 */
import { act, cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NODE_HEIGHT, NODE_WIDTH } from "../state/graph.js";
import type { NodeStatuses } from "../state/types.js";
import { PipelineGraph } from "./components/PipelineGraph.js";

/** Like a browser: reports each element once when it starts being observed. */
class ReportingResizeObserver {
  static enabled = true;
  readonly #callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.#callback = callback;
  }
  observe(target: Element): void {
    if (!ReportingResizeObserver.enabled) return;
    queueMicrotask(() => {
      const entry = { target } as unknown as ResizeObserverEntry;
      this.#callback([entry], this);
    });
  }
  unobserve(): void {
    // Nothing is queued per element.
  }
  disconnect(): void {
    // Nothing is queued per element.
  }
}

class Matrix {
  readonly m22 = 1;
}

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", ReportingResizeObserver);
  vi.stubGlobal("DOMMatrixReadOnly", Matrix);
  // React Flow reads offsetWidth/offsetHeight to measure the pane and the boxes.
  Object.defineProperties(HTMLElement.prototype, {
    offsetWidth: { configurable: true, get: () => NODE_WIDTH },
    offsetHeight: { configurable: true, get: () => NODE_HEIGHT },
  });
});

afterEach(() => {
  cleanup();
  ReportingResizeObserver.enabled = true;
});

afterAll(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "offsetWidth");
  Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
});

const statuses: NodeStatuses = {
  sentinel: "done",
  analyst: "done",
  commander: "done",
  responder: "active",
  fixer: "idle",
  judge: "idle",
  pr: "idle",
  reporter: "idle",
};

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

function graph(root: HTMLElement) {
  const nodes = [...root.querySelectorAll<HTMLElement>(".react-flow__node")];
  return {
    nodes: nodes.length,
    hidden: nodes.filter((node) => getComputedStyle(node).visibility === "hidden").length,
    edges: [...root.querySelectorAll(".react-flow__edge")].map((edge) =>
      edge.getAttribute("data-id"),
    ),
    paths: [...root.querySelectorAll(".react-flow__edge-path")].map((path) =>
      path.getAttribute("d"),
    ),
    status: (id: string) =>
      root.querySelector(`[data-id="${id}"] .agent`)?.getAttribute("data-status"),
  };
}

const EDGES = [
  "sentinel-analyst",
  "analyst-commander",
  "commander-responder",
  "responder-fixer",
  "fixer-judge",
  "judge-pr",
  "responder-reporter",
];

describe("pipeline graph", () => {
  it("shows every box and arrow even before the browser measures anything", async () => {
    ReportingResizeObserver.enabled = false;
    const view = render(createElement(PipelineGraph, { statuses }));
    await settle();
    const drawn = graph(view.container);
    expect(drawn.nodes).toBe(8);
    expect(drawn.hidden).toBe(0);
    expect(drawn.edges).toEqual(EDGES);
    expect(drawn.paths.every((d) => d?.startsWith("M") === true)).toBe(true);
  });

  it("stays visible across re-renders with fresh status objects and new statuses", async () => {
    const view = render(createElement(PipelineGraph, { statuses }));
    await settle();
    expect(graph(view.container).hidden).toBe(0);

    // The screen re-renders every second with a new (but equal) statuses object.
    view.rerender(createElement(PipelineGraph, { statuses: { ...statuses } }));
    expect(graph(view.container).hidden).toBe(0);
    expect(graph(view.container).edges).toEqual(EDGES);

    // A real change rebuilds the boxes: still visible straight away, with the new status.
    view.rerender(createElement(PipelineGraph, { statuses: { ...statuses, fixer: "active" } }));
    const drawn = graph(view.container);
    expect(drawn.hidden).toBe(0);
    expect(drawn.edges).toEqual(EDGES);
    expect(drawn.status("fixer")).toBe("active");
    await settle();
    expect(graph(view.container).hidden).toBe(0);
  });

  it("draws the arrow down to the Fixer from the Responder's bottom to the Fixer's top", async () => {
    ReportingResizeObserver.enabled = false;
    const view = render(createElement(PipelineGraph, { statuses }));
    await settle();
    const edge = view.container.querySelector('[data-id="responder-fixer"] .react-flow__edge-path');
    const d = edge?.getAttribute("d") ?? "";
    const numbers = [...d.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
    // Starts at the Responder's bottom centre (690 + 90, 0 + 92) and ends at the Fixer's top
    // centre (690 + 90, 160); React Flow joins at the outer edge of the 6 px handle.
    expect(numbers.slice(0, 2)).toEqual([690 + NODE_WIDTH / 2, NODE_HEIGHT + 3]);
    expect(numbers.slice(-2)).toEqual([690 + NODE_WIDTH / 2, 160 - 3]);
  });
});
