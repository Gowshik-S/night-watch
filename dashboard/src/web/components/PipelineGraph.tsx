import {
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeHandle,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import { memo } from "react";
import {
  NODE_HANDLES,
  NODE_HEIGHT,
  NODE_WIDTH,
  graphEdges,
  graphNodes,
  sameStatuses,
  type HandleSide,
} from "../../state/graph.js";
import type { NodeStatus, NodeStatuses } from "../../state/types.js";

type AgentNode = Node<{ label: string; role: string; status: NodeStatus }, "agent">;

const STATUS_WORDS: Readonly<Record<NodeStatus, string>> = {
  idle: "waiting",
  active: "working",
  done: "done",
  failed: "failed",
};

function AgentBox({ data }: NodeProps<AgentNode>) {
  return (
    <div className={`agent agent-${data.status}`} data-status={data.status}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="agent-name">{data.label}</div>
      <div className="agent-role">{data.role}</div>
      <div className="agent-status">{STATUS_WORDS[data.status]}</div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
      <Handle id="down" type="source" position={Position.Bottom} isConnectable={false} />
      <Handle id="up" type="target" position={Position.Top} isConnectable={false} />
    </div>
  );
}

const NODE_TYPES = { agent: AgentBox };

const SIDES: Readonly<Record<HandleSide, Position>> = {
  left: Position.Left,
  right: Position.Right,
  top: Position.Top,
  bottom: Position.Bottom,
};

/** Where AgentBox draws its handles, so arrows can be drawn before the browser measures them. */
const HANDLES: NodeHandle[] = NODE_HANDLES.map((handle) => ({
  id: handle.id,
  type: handle.type,
  position: SIDES[handle.side],
  x: handle.x,
  y: handle.y,
  width: handle.width,
  height: handle.height,
}));

const fitOnInit = (flow: ReactFlowInstance<AgentNode>): void => {
  void flow.fitView();
};

/**
 * Read-only: nothing can be dragged, connected, selected or deleted.
 *
 * React Flow hides a box until it knows its size and draws an arrow only between known handles. The
 * boxes are controlled (rebuilt from the statuses), so every rebuild drops what React Flow measured.
 * Giving each box its fixed size and handles keeps the graph visible on every render, and `memo`
 * skips rebuilding while the statuses stay the same (the screen re-renders every second).
 */
function PipelineGraphView({ statuses }: { readonly statuses: NodeStatuses }) {
  const nodes: AgentNode[] = graphNodes(statuses).map((node) => ({
    id: node.id,
    type: "agent",
    position: { x: node.x, y: node.y },
    width: NODE_WIDTH,
    height: NODE_HEIGHT,
    measured: { width: NODE_WIDTH, height: NODE_HEIGHT },
    handles: HANDLES,
    data: { label: node.label, role: node.role, status: node.status },
    draggable: false,
    selectable: false,
    connectable: false,
    deletable: false,
  }));
  const edges: Edge[] = graphEdges(statuses).map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.sourceHandle,
    targetHandle: edge.targetHandle,
    animated: edge.animated,
    className: `edge-${edge.status}`,
    selectable: false,
    deletable: false,
  }));
  return (
    <div className="pipeline" aria-label="Agent pipeline">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        fitView
        onInit={fitOnInit}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        panOnDrag={false}
        zoomOnScroll={false}
        zoomOnPinch={false}
        zoomOnDoubleClick={false}
        preventScrolling={false}
        proOptions={{ hideAttribution: true }}
      />
    </div>
  );
}

export const PipelineGraph = memo(PipelineGraphView, (before, after) =>
  sameStatuses(before.statuses, after.statuses),
);
