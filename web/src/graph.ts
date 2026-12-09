import type { Edge as RFEdge, Node as RFNode } from "@xyflow/react";
import type { NodeType, WfEdge, WfNode } from "./api";

export interface NodeData extends Record<string, unknown> { inst: Omit<WfNode, "position">; def?: NodeType }
export type SfNode = RFNode<NodeData, "sf">;

export const toRfNode = (n: WfNode, defs: Map<string, NodeType>): SfNode => {
  const { position, ...inst } = n;
  return { id: n.id, type: "sf", position: { ...position }, data: { inst, def: defs.get(n.type) } };
};
export const edgeId = (e: Pick<WfEdge, "from" | "to">) => `e_${e.from.nodeId}_${e.from.port}__${e.to.nodeId}_${e.to.port}`.slice(0, 120);
export const toRfEdge = (e: WfEdge): RFEdge => ({ id: e.id, source: e.from.nodeId, sourceHandle: e.from.port, target: e.to.nodeId, targetHandle: e.to.port });
export const toWfNodes = (ns: SfNode[]): WfNode[] => ns.map(n => ({ ...n.data.inst, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) } }));
export const toWfEdges = (es: RFEdge[]): WfEdge[] => es.map(e => ({ id: e.id, from: { nodeId: e.source, port: e.sourceHandle ?? "" }, to: { nodeId: e.target, port: e.targetHandle ?? "" } }));

/** Deterministic hue per port type so equal types look equal and a mismatch is visible before you drop the wire. */
export const typeColor = (t: string) => { let h = 0; for (const c of t) h = (h * 31 + c.charCodeAt(0)) % 360; return `hsl(${h} 62% 62%)`; };

export function reaches(edges: WfEdge[] | RFEdge[], from: string, to: string): boolean {
  const next = new Map<string, string[]>();
  for (const e of edges as any[]) { const s = e.source ?? e.from.nodeId, t = e.target ?? e.to.nodeId; (next.get(s) ?? next.set(s, []).get(s)!).push(t); }
  const seen = new Set<string>(); const st = [from];
  while (st.length) { const x = st.pop()!; if (x === to) return true; if (seen.has(x)) continue; seen.add(x); st.push(...(next.get(x) ?? [])); }
  return false;
}
export const uniqueId = (base: string, taken: Set<string>) => { const b = base.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 50); let i = 1; while (taken.has(`${b}_${i}`)) i++; return `${b}_${i}`; };
