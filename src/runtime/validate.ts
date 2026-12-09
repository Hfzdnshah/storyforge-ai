import { Workflow, type Workflow as WF } from "../schema/index.js";
import { getNode } from "./registry.js";

export interface Issue { level: "error" | "warning"; nodeId?: string; port?: string; code: string; message: string }

export function validateWorkflow(raw: unknown): { ok: boolean; issues: Issue[]; workflow?: WF; order?: string[] } {
  const issues: Issue[] = [];
  const parsed = Workflow.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.map(i => ({ level: "error" as const, code: "SCHEMA", message: `${i.path.join(".")}: ${i.message}` })) };
  }
  const wf = parsed.data;
  const ids = new Set<string>();
  for (const n of wf.nodes) { if (ids.has(n.id)) issues.push({ level: "error", nodeId: n.id, code: "DUP_NODE", message: `duplicate node id ${n.id}` }); ids.add(n.id); }
  const edgeIds = new Set<string>();
  for (const e of wf.edges) { if (edgeIds.has(e.id)) issues.push({ level: "error", code: "DUP_EDGE", message: `duplicate edge id ${e.id}` }); edgeIds.add(e.id); }
  const byId = new Map(wf.nodes.map(n => [n.id, n]));
  const defs = new Map<string, ReturnType<typeof getNode>>();
  for (const n of wf.nodes) {
    const d = getNode(n.type, n.version);
    defs.set(n.id, d);
    if (!d) { issues.push({ level: "error", nodeId: n.id, code: "UNKNOWN_NODE", message: `unknown node type ${n.type}@${n.version}` }); continue; }
    if (d.unavailable && !n.disabled) issues.push({ level: "error", nodeId: n.id, code: "UNAVAILABLE", message: `${d.label} is unavailable: ${d.unavailable}` });
    const pr = d.paramsSchema.safeParse(n.params);
    if (!pr.success) for (const i of pr.error.issues) issues.push({ level: "error", nodeId: n.id, code: "PARAM", message: `param ${i.path.join(".")}: ${i.message}` });
  }
  const incoming = new Map<string, number>();
  for (const e of wf.edges) {
    const f = byId.get(e.from.nodeId), t = byId.get(e.to.nodeId);
    if (!f || !t) { issues.push({ level: "error", code: "DANGLING_EDGE", message: `edge ${e.id} references missing node` }); continue; }
    const fd = defs.get(f.id), td = defs.get(t.id);
    if (!fd || !td) continue;
    const op = fd.outputs.find(o => o.key === e.from.port), ip = td.inputs.find(i => i.key === e.to.port);
    if (!op) { issues.push({ level: "error", nodeId: f.id, port: e.from.port, code: "NO_OUT_PORT", message: `${f.id} has no output ${e.from.port}` }); continue; }
    if (!ip) { issues.push({ level: "error", nodeId: t.id, port: e.to.port, code: "NO_IN_PORT", message: `${t.id} has no input ${e.to.port}` }); continue; }
    if (op.type !== ip.type) issues.push({ level: "error", nodeId: t.id, port: e.to.port, code: "TYPE_MISMATCH", message: `${f.id}.${op.key} (${op.type}) cannot connect to ${t.id}.${ip.key} (${ip.type}); use an explicit conversion node` });
    const k = `${t.id}.${ip.key}`; incoming.set(k, (incoming.get(k) ?? 0) + 1);
    if (!ip.multiple && incoming.get(k)! > 1) issues.push({ level: "error", nodeId: t.id, port: ip.key, code: "CARDINALITY", message: `${t.id}.${ip.key} accepts a single connection` });
  }
  for (const n of wf.nodes) {
    const d = defs.get(n.id); if (!d || n.disabled) continue;
    for (const ip of d.inputs) if (ip.required && !incoming.get(`${n.id}.${ip.key}`)) issues.push({ level: "error", nodeId: n.id, port: ip.key, code: "MISSING_INPUT", message: `required input ${n.id}.${ip.key} (${ip.type}) is not connected` });
  }
  for (const o of wf.outputs) if (!byId.has(o.nodeId)) issues.push({ level: "error", code: "BAD_OUTPUT", message: `output references missing node ${o.nodeId}` });
  // cycle detection (Kahn)
  const indeg = new Map(wf.nodes.map(n => [n.id, 0])); const adj = new Map<string, string[]>();
  for (const e of wf.edges) if (byId.has(e.from.nodeId) && byId.has(e.to.nodeId)) { indeg.set(e.to.nodeId, indeg.get(e.to.nodeId)! + 1); (adj.get(e.from.nodeId) ?? adj.set(e.from.nodeId, []).get(e.from.nodeId)!).push(e.to.nodeId); }
  const q = wf.nodes.filter(n => indeg.get(n.id) === 0).map(n => n.id).sort(); const order: string[] = [];
  while (q.length) { const id = q.shift()!; order.push(id); for (const m of (adj.get(id) ?? []).sort()) { indeg.set(m, indeg.get(m)! - 1); if (indeg.get(m) === 0) q.push(m); } }
  if (order.length !== wf.nodes.length) issues.push({ level: "error", code: "CYCLE", message: `graph contains a cycle (${wf.nodes.length - order.length} nodes involved)` });
  return { ok: !issues.some(i => i.level === "error"), issues, workflow: wf, order };
}
