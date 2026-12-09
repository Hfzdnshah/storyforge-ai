import type { NodeDefinition } from "./types.js";
const defs = new Map<string, NodeDefinition>();
export function registerNode(d: NodeDefinition) {
  const k = `${d.type}@${d.version}`;
  if (defs.has(k)) throw new Error(`duplicate node ${k}`);
  defs.set(k, d);
}
export function getNode(type: string, version: number): NodeDefinition | undefined { return defs.get(`${type}@${version}`); }
export function listNodes(): NodeDefinition[] { return [...defs.values()]; }
