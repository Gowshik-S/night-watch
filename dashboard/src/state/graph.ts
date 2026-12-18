/** The pipeline graph's boxes and arrows as plain data (React Flow draws them). Pure. */
import type { NodeId, NodeStatus, NodeStatuses } from "./types.js";

export interface GraphNode {
  readonly id: NodeId;
  readonly label: string;
  readonly role: string;
  readonly x: number;
  readonly y: number;
  readonly status: NodeStatus;
}

export interface GraphEdge {
  readonly id: string;
  readonly source: NodeId;
  readonly target: NodeId;
  /** Handle ids on the two boxes (`null`: the default handle). */
  readonly sourceHandle: string | null;
  readonly targetHandle: string | null;
  /** The arrow moves while the box it points at is working. */
  readonly animated: boolean;
  readonly status: NodeStatus;
}

export type HandleSide = "left" | "right" | "top" | "bottom";

/** A connection point on a box, relative to the box's top-left corner. */
export interface GraphHandle {
  /** `null` is React Flow's default handle of that type. */
  readonly id: string | null;
  readonly type: "source" | "target";
  readonly side: HandleSide;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Every box has a fixed size, so React Flow can place the boxes and draw the arrows before (and
 * without) measuring them in the browser.
 */
export const NODE_WIDTH = 180;
export const NODE_HEIGHT = 92;
/** React Flow's default handle is 6 by 6 pixels, centred on the box's edge. */
const HANDLE_SIZE = 6;

function handleAt(id: string | null, type: GraphHandle["type"], side: HandleSide): GraphHandle {
  const half = HANDLE_SIZE / 2;
  const across = {
    left: -half,
    right: NODE_WIDTH - half,
    top: NODE_WIDTH / 2 - half,
    bottom: NODE_WIDTH / 2 - half,
  };
  const down = {
    left: NODE_HEIGHT / 2 - half,
    right: NODE_HEIGHT / 2 - half,
    top: -half,
    bottom: NODE_HEIGHT - half,
  };
  return {
    id,
    type,
    side,
    x: across[side],
    y: down[side],
    width: HANDLE_SIZE,
    height: HANDLE_SIZE,
  };
}

/**
 * The four handles each box draws: arrows along the top row go left to right; the arrow down to the
 * Fixer leaves from the bottom (`down`) and arrives at the top (`up`).
 */
export const NODE_HANDLES: readonly GraphHandle[] = [
  handleAt(null, "target", "left"),
  handleAt(null, "source", "right"),
  handleAt("down", "source", "bottom"),
  handleAt("up", "target", "top"),
];

const LAYOUT: readonly Omit<GraphNode, "status">[] = [
  { id: "sentinel", label: "Sentinel", role: "watches the logs", x: 0, y: 0 },
  { id: "analyst", label: "Analyst", role: "attack or rush?", x: 230, y: 0 },
  { id: "commander", label: "Commander", role: "picks the action", x: 460, y: 0 },
  { id: "responder", label: "Responder", role: "applies it", x: 690, y: 0 },
  { id: "fixer", label: "Fixer (Tirion)", role: "patches the weak spot", x: 690, y: 160 },
  { id: "judge", label: "Judge", role: "checks the fix", x: 920, y: 160 },
  { id: "pr", label: "Pull request", role: "for a person to merge", x: 1150, y: 160 },
  { id: "reporter", label: "Reporter", role: "morning report", x: 1150, y: 0 },
];

const LINKS: readonly (readonly [NodeId, NodeId])[] = [
  ["sentinel", "analyst"],
  ["analyst", "commander"],
  ["commander", "responder"],
  ["responder", "fixer"],
  ["fixer", "judge"],
  ["judge", "pr"],
  ["responder", "reporter"],
];

/** Same statuses, same graph: lets the screen skip handing React Flow new boxes every second. */
export function sameStatuses(a: NodeStatuses, b: NodeStatuses): boolean {
  return LAYOUT.every(({ id }) => a[id] === b[id]);
}

export function graphNodes(statuses: NodeStatuses): GraphNode[] {
  return LAYOUT.map((node) => ({ ...node, status: statuses[node.id] }));
}

export function graphEdges(statuses: NodeStatuses): GraphEdge[] {
  return LINKS.map(([source, target]) => ({
    id: `${source}-${target}`,
    source,
    target,
    // The Fixer sits below the Responder, so that arrow goes down instead of across.
    sourceHandle: target === "fixer" ? "down" : null,
    targetHandle: target === "fixer" ? "up" : null,
    animated: statuses[target] === "active",
    status: statuses[target],
  }));
}
