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
  /** The arrow moves while the box it points at is working. */
  readonly animated: boolean;
  readonly status: NodeStatus;
}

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

export function graphNodes(statuses: NodeStatuses): GraphNode[] {
  return LAYOUT.map((node) => ({ ...node, status: statuses[node.id] }));
}

export function graphEdges(statuses: NodeStatuses): GraphEdge[] {
  return LINKS.map(([source, target]) => ({
    id: `${source}-${target}`,
    source,
    target,
    animated: statuses[target] === "active",
    status: statuses[target],
  }));
}
