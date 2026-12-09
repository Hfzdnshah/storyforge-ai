import { ComfyClient, DEFAULT_COMFY_URL, primeComfyFingerprint } from "../comfy/index.js";

/** Base URLs of every ComfyUI-backed node (`comfy.workflow`) in a workflow graph, deduplicated. */
export function comfyBaseUrls(graph: unknown): string[] {
  const nodes = (graph as { nodes?: Array<{ type?: unknown; params?: { baseUrl?: unknown } }> } | undefined)?.nodes;
  if (!Array.isArray(nodes)) return [];
  const urls = new Set<string>();
  for (const n of nodes) {
    if (n?.type !== "comfy.workflow") continue;
    const p = n.params?.baseUrl;
    urls.add(typeof p === "string" && p ? p : process.env.COMFY_URL ?? DEFAULT_COMFY_URL);
  }
  return [...urls];
}

/** Primes the Comfy fingerprint cache for each ComfyUI endpoint the workflow uses. Non-fatal: failures are logged, never thrown. */
export async function primeComfyForWorkflow(graph: unknown, log: (m: string) => void = () => {}): Promise<{ primed: string[]; failed: string[] }> {
  const res = { primed: [] as string[], failed: [] as string[] };
  for (const baseUrl of comfyBaseUrls(graph)) {
    try {
      const client = new ComfyClient({ baseUrl, allowHosts: process.env.COMFY_ALLOW_HOSTS?.split(",").map(s => s.trim()).filter(Boolean), timeoutMs: 3000, heavyTimeoutMs: 20_000 });
      await primeComfyFingerprint(client); res.primed.push(baseUrl);
    } catch (e: any) { res.failed.push(baseUrl); log(`comfy: could not prime fingerprint for ${baseUrl} (${String(e?.message ?? e).slice(0, 200)}); continuing`); }
  }
  return res;
}
