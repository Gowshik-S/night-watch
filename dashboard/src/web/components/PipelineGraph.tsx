import { Handle, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import { graphEdges, graphNodes } from "../../state/graph.js";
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

/** Read-only: nothing can be dragged, connected, selected or deleted. */
export function PipelineGraph({ statuses }: { readonly statuses: NodeStatuses }) {
  const nodes: AgentNode[] = graphNodes(statuses).map((node) => ({
    id: node.id,
    type: "agent",
    position: { x: node.x, y: node.y },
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
    ...(edge.target === "fixer" ? { sourceHandle: "down", targetHandle: "up" } : {}),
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
