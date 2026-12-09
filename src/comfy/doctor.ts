import { ComfyClient, DEFAULT_COMFY_URL } from "./client.js";
import { ComfyError } from "./errors.js";
import { classifyNode } from "./graph.js";

export interface ComfyDoctorDetail {
  url: string; reachable: boolean; version?: string; devices?: Array<{ name: string; type: string; vramTotalGB?: number; vramFreeGB?: number }>;
  nodeTypeCount?: number; checkpointCount?: number; checkpoints?: string[]; customNodeClasses?: number; paidApiNodeClasses?: number;
  gpuBackend?: "cuda" | "mps" | "cpu" | "other" | "none"; error?: { code: string; message: string; hint?: string }; verified: "live-probe" | "not-reachable";
}
/** Read-only probe for `sf doctor`. Never submits prompts. */
export async function comfyDoctorDetail(o: { baseUrl?: string; allowHosts?: string[]; timeoutMs?: number } = {}): Promise<ComfyDoctorDetail> {
  const url = o.baseUrl ?? process.env.COMFY_URL ?? DEFAULT_COMFY_URL;
  try {
    const c = new ComfyClient({ baseUrl: url, allowHosts: o.allowHosts ?? process.env.COMFY_ALLOW_HOSTS?.split(",").map(s => s.trim()).filter(Boolean), timeoutMs: o.timeoutMs ?? 3000, heavyTimeoutMs: Math.max(o.timeoutMs ?? 3000, 20_000) });
    const p = await c.probe();
    const trust = Object.entries(p.objectInfo).map(([k, v]) => classifyNode(k, v));
    const t = p.devices[0]?.type?.toLowerCase();
    const gb = (n?: number) => n === undefined ? undefined : Math.round(n / 1e9 * 10) / 10;
    return { url: c.baseUrl, reachable: true, version: p.version, devices: p.devices.map(d => ({ name: d.name, type: d.type, vramTotalGB: gb(d.vramTotal), vramFreeGB: gb(d.vramFree) })),
      nodeTypeCount: p.nodeTypes.length, checkpointCount: p.checkpoints.length, checkpoints: p.checkpoints.slice(0, 50), customNodeClasses: trust.filter(x => x === "custom").length, paidApiNodeClasses: trust.filter(x => x === "paid_api").length,
      gpuBackend: !t ? "none" : t.includes("cuda") ? "cuda" : t.includes("mps") ? "mps" : t.includes("cpu") ? "cpu" : "other", verified: "live-probe" };
  } catch (e: any) {
    const ce = e instanceof ComfyError ? e : new ComfyError("UNREACHABLE", String(e?.message ?? e));
    return { url, reachable: false, error: { code: ce.code, message: ce.message, hint: ce.hint }, verified: "not-reachable" };
  }
}
