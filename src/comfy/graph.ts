import crypto from "node:crypto";
import { ComfyError } from "./errors.js";

export type ApiGraph = Record<string, { class_type: string; inputs: Record<string, unknown>; _meta?: unknown }>;
export interface GraphIssue { level: "error" | "warning"; code: string; nodeId?: string; field?: string; message: string }
export interface ValidateOptions {
  /** Trusted, host-owned allowlist of class_types (custom/api/unknown) the owner has pre-authorized. NEVER read from graph JSON. */
  allowNodeTypes?: string[];
}
export const MAX_GRAPH_NODES = 1000;
export const MAX_GRAPH_BYTES = 8 * 1024 * 1024;

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as any).sort().map(k => `${JSON.stringify(k)}:${stableStringify((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/** Extract combo options from an /object_info input spec (legacy `[[a,b],cfg]` and new `["COMBO",{options}]`). */
export function comboOptions(spec: unknown): string[] | undefined {
  if (!Array.isArray(spec)) return undefined;
  if (Array.isArray(spec[0])) return spec[0].every(x => typeof x === "string") ? (spec[0] as string[]) : undefined;
  if (spec[0] === "COMBO" && spec[1] && Array.isArray((spec[1] as any).options)) return (spec[1] as any).options.filter((x: unknown) => typeof x === "string");
  return undefined;
}
const normModel = (s: string) => s.replace(/\\/g, "/");

/** Conservative fallback list of core ComfyUI classes, used only when /object_info lacks python_module. */
const CORE_FALLBACK = new Set(["CheckpointLoaderSimple", "CLIPTextEncode", "KSampler", "KSamplerAdvanced", "EmptyLatentImage", "VAEDecode", "VAEEncode", "SaveImage", "PreviewImage", "LoadImage", "LoraLoader", "VAELoader", "CLIPSetLastLayer", "LatentUpscale", "ImageScale", "ConditioningCombine", "ControlNetLoader", "ControlNetApply", "UNETLoader", "DualCLIPLoader", "CLIPLoader", "EmptySD3LatentImage", "ModelSamplingFlux", "FluxGuidance", "BasicGuider", "KSamplerSelect", "BasicScheduler", "RandomNoise", "SamplerCustomAdvanced", "ImageScaleBy", "SaveAnimatedWEBP", "SaveAnimatedPNG"]);

export type NodeTrust = "core" | "custom" | "paid_api" | "missing";
export function classifyNode(cls: string, info: any): NodeTrust {
  if (!info) return "missing";
  const mod = String(info.python_module ?? ""), cat = String(info.category ?? "");
  if (/^comfy_api_nodes/.test(mod) || /^api node/i.test(cat)) return "paid_api";
  if (/^custom_nodes/.test(mod)) return "custom";
  if (mod === "nodes" || /^comfy_extras/.test(mod) || /^comfy_api/.test(mod)) return "core";
  if (!mod) return CORE_FALLBACK.has(cls) ? "core" : "custom";
  return "custom";
}

export function validateApiGraph(graph: unknown, objectInfo: Record<string, any> | undefined, opts: ValidateOptions = {}): { ok: boolean; issues: GraphIssue[]; nodeTypes: string[] } {
  const issues: GraphIssue[] = []; const err = (code: string, message: string, nodeId?: string, field?: string) => issues.push({ level: "error", code, nodeId, field, message });
  const allow = new Set(opts.allowNodeTypes ?? []);
  if (!graph || typeof graph !== "object" || Array.isArray(graph)) { err("MALFORMED", "API graph must be a JSON object keyed by node id"); return { ok: false, issues, nodeTypes: [] }; }
  const ids = Object.keys(graph as object);
  if (!ids.length) err("MALFORMED", "API graph is empty");
  if (ids.length > MAX_GRAPH_NODES) err("TOO_LARGE", `graph has ${ids.length} nodes (limit ${MAX_GRAPH_NODES})`);
  const types = new Set<string>();
  for (const id of ids) {
    const n = (graph as any)[id];
    if (!n || typeof n !== "object" || typeof n.class_type !== "string" || !n.inputs || typeof n.inputs !== "object" || Array.isArray(n.inputs)) { err("MALFORMED", `node ${id} must have string class_type and inputs object`, id); continue; }
    types.add(n.class_type);
    for (const [f, v] of Object.entries<any>(n.inputs)) {
      if (Array.isArray(v) && v.length === 2 && typeof v[1] === "number" && (typeof v[0] === "string" || typeof v[0] === "number")) {
        if (!(String(v[0]) in (graph as object))) err("DANGLING_LINK", `node ${id}.${f} links to missing node ${v[0]}`, id, f);
      }
    }
  }
  if (objectInfo) {
    for (const id of ids) {
      const n = (graph as any)[id]; if (!n || typeof n.class_type !== "string" || !n.inputs) continue;
      const cls: string = n.class_type, info = objectInfo[cls];
      if (!info) { err("MISSING_NODE_TYPE", `node ${id}: type "${cls}" is not installed on the ComfyUI server (install the custom node yourself after reviewing it; StoryForge never installs nodes)`, id); continue; }
      const trust = classifyNode(cls, info);
      if (trust === "paid_api" && !allow.has(cls)) err("PAID_NODE", `node ${id}: "${cls}" is a ComfyUI API node that calls a paid/remote service; denied unless the owner allowlists it`, id);
      else if (trust === "custom" && !allow.has(cls)) err("UNTRUSTED_NODE", `node ${id}: "${cls}" is a custom/unknown node (may run arbitrary code or make network calls); denied unless the owner allowlists it`, id);
      const req = { ...(info.input?.required ?? {}), ...(info.input?.optional ?? {}) };
      for (const [f, v] of Object.entries<any>(n.inputs)) {
        if (typeof v !== "string") continue;
        const opts2 = comboOptions(req[f]);
        if (!opts2) continue;
        if (cls === "LoadImage" && f === "image") continue; // replaced by upload when mapped; checked at submit
        if (!opts2.map(normModel).includes(normModel(v))) {
          const modelish = /(_name|model|ckpt|lora|vae)/i.test(f);
          err(modelish ? "MISSING_MODEL" : "INVALID_OPTION", `node ${id}.${f}: "${v}" is not an available option (${opts2.length} installed${modelish ? "; model file missing" : ""})`, id, f);
        }
      }
    }
  }
  return { ok: !issues.some(i => i.level === "error"), issues, nodeTypes: [...types].sort() };
}

// ---------- import ----------
export interface ImportResult {
  ok: boolean; format: "api" | "ui" | "unknown" | "malformed"; graph?: ApiGraph; sha256?: string; nodeCount?: number; nodeTypes?: string[];
  errors: string[]; notes: string[]; guidance?: string;
}
export const EXPORT_API_GUIDANCE = "This looks like a ComfyUI editor (UI) workflow. StoryForge will not guess a conversion (widget order and custom nodes make that unsafe). In ComfyUI open Settings > enable 'Dev mode options', then use Workflow > Export (API) / 'Save (API Format)' and import that file instead. Keep the UI workflow separately for editing.";

export function importApiGraph(input: string | unknown): ImportResult {
  const res: ImportResult = { ok: false, format: "unknown", errors: [], notes: [] };
  let j: unknown = input;
  if (typeof input === "string") {
    if (Buffer.byteLength(input) > MAX_GRAPH_BYTES) { res.format = "malformed"; res.errors.push(`file too large (> ${MAX_GRAPH_BYTES} bytes)`); return res; }
    try { j = JSON.parse(input); } catch (e: any) { res.format = "malformed"; res.errors.push(`not valid JSON: ${e.message}`); return res; }
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) { res.format = "malformed"; res.errors.push("top-level JSON must be an object"); return res; }
  let o = j as Record<string, any>;
  if (Array.isArray(o.nodes) && (Array.isArray(o.links) || "last_node_id" in o || "version" in o)) { res.format = "ui"; res.guidance = EXPORT_API_GUIDANCE; res.errors.push("UI-format workflow detected; refusing to convert"); return res; }
  if (o.prompt && typeof o.prompt === "object" && !("class_type" in o.prompt) && Object.values(o.prompt).every((v: any) => v && typeof v === "object" && "class_type" in v)) { o = o.prompt; res.notes.push("unwrapped {prompt: ...} body"); }
  const keys = Object.keys(o);
  if (keys.some(k => k === "__proto__" || k === "constructor" || k === "prototype")) { res.format = "malformed"; res.errors.push("forbidden key in graph"); return res; }
  if (!keys.length) { res.format = "malformed"; res.errors.push("empty object"); return res; }
  if (keys.length > MAX_GRAPH_NODES) { res.format = "malformed"; res.errors.push(`too many nodes (${keys.length} > ${MAX_GRAPH_NODES})`); return res; }
  const v = validateApiGraph(o, undefined);
  if (!v.ok) { res.format = keys.some(k => (o[k] as any)?.class_type) ? "api" : "unknown"; res.errors.push(...v.issues.map(i => i.message)); if (res.format === "unknown") res.guidance = "Expected ComfyUI API format: an object of {\"<id>\": {\"class_type\": ..., \"inputs\": {...}}}. " + EXPORT_API_GUIDANCE; return res; }
  res.ok = true; res.format = "api"; res.graph = o as ApiGraph; res.nodeCount = keys.length; res.nodeTypes = v.nodeTypes;
  res.sha256 = sha(stableStringify(o));
  return res;
}

// ---------- mappings ----------
export interface FieldRef { nodeId: string; field: string }
export interface Mappings { prompt?: FieldRef; negative?: FieldRef; seed?: FieldRef; width?: FieldRef; height?: FieldRef; model?: FieldRef; image?: FieldRef; outputNodeIds: string[] }
export interface MappingValues { prompt?: string; negative?: string; seed?: number; width?: number; height?: number; model?: string; image?: string }

/** Returns a patched deep copy. Refuses to overwrite linked inputs or write to missing fields. */
export function applyMappings(graph: ApiGraph, m: Mappings, v: MappingValues): ApiGraph {
  const g: ApiGraph = JSON.parse(JSON.stringify(graph));
  for (const k of ["prompt", "negative", "seed", "width", "height", "model", "image"] as const) {
    const val = v[k]; if (val === undefined) continue;
    const ref = m[k]; if (!ref) throw new ComfyError("INVALID_GRAPH", `a value for "${k}" was supplied but no mapping.${k} is configured`);
    const n = g[ref.nodeId]; if (!n) throw new ComfyError("INVALID_GRAPH", `mapping.${k}: node ${ref.nodeId} not in graph`);
    if (!(ref.field in n.inputs)) throw new ComfyError("INVALID_GRAPH", `mapping.${k}: ${ref.nodeId}.${ref.field} does not exist`);
    const cur = n.inputs[ref.field];
    if (Array.isArray(cur) && cur.length === 2 && typeof cur[1] === "number") throw new ComfyError("INVALID_GRAPH", `mapping.${k}: ${ref.nodeId}.${ref.field} is a link, refusing to overwrite`);
    n.inputs[ref.field] = val;
  }
  for (const id of m.outputNodeIds) if (!g[id]) throw new ComfyError("INVALID_GRAPH", `outputNodeIds: node ${id} not in graph`);
  return g;
}
