import crypto from "node:crypto";
import { ComfyClient, type OutputFile, type Progress, type ProbeResult } from "./client.js";
import { ComfyError } from "./errors.js";
import { stableStringify, validateApiGraph, type ApiGraph, type ValidateOptions } from "./graph.js";
import type { JobJournal } from "./storage.js";

export interface RunJobOptions {
  journal: JobJournal; key: string; outputNodeIds: string[]; signal?: AbortSignal; onProgress?: (p: Progress) => void; log?: (m: string) => void;
  onJobId?: (promptId: string) => void; policy?: ValidateOptions; probe?: ProbeResult; pollMs?: number; timeoutMs?: number;
}
export interface RunJobResult { promptId: string; files: OutputFile[]; skipped: Array<{ nodeId: string; reason: string }>; reconciled: boolean; probe: ProbeResult }

/** probe -> validate -> (reconcile | submit) -> wait -> fetch. Fails loudly; never fabricates output. */
export async function runComfyJob(client: ComfyClient, graph: ApiGraph, o: RunJobOptions): Promise<RunJobResult> {
  const log = o.log ?? (() => {});
  const probe = o.probe ?? await client.probe();
  const v = validateApiGraph(graph, probe.objectInfo, o.policy);
  if (!v.ok) {
    const e = v.issues.filter(i => i.level === "error");
    const code = e.some(i => i.code === "MISSING_MODEL") ? "MISSING_MODEL" : e.some(i => i.code === "MISSING_NODE_TYPE") ? "MISSING_NODE" : e.some(i => i.code === "UNTRUSTED_NODE" || i.code === "PAID_NODE") ? "UNTRUSTED_GRAPH" : "INVALID_GRAPH";
    throw new ComfyError(code, "workflow validation failed: " + e.map(i => i.message).join("; ").slice(0, 1200), e);
  }
  const graphHash = crypto.createHash("sha256").update(stableStringify(graph)).digest("hex");
  const rec = o.journal.get(o.key); let promptId: string | undefined; let reconciled = false;
  if (rec && rec.graphHash === graphHash && rec.state !== "cancelled") {
    promptId = rec.promptId; client.adopt(promptId); reconciled = true;
    log(`reconciling existing ComfyUI job ${promptId} instead of resubmitting`); o.onJobId?.(promptId);
  } else {
    promptId = (await client.submit(graph, { onSubmitted: id => { o.journal.put(o.key, { promptId: id, graphHash, baseUrl: client.baseUrl, submittedAt: Date.now(), state: "submitted" }); o.onJobId?.(id); log(`submitted ComfyUI prompt ${id}`); } })).promptId;
  }
  try {
    const entry = await client.waitForCompletion(promptId, { signal: o.signal, onProgress: o.onProgress, pollMs: o.pollMs, timeoutMs: o.timeoutMs });
    const out = await client.fetchOutputs(promptId, entry, { outputNodeIds: o.outputNodeIds });
    o.journal.put(o.key, { promptId, graphHash, baseUrl: client.baseUrl, submittedAt: rec?.submittedAt ?? Date.now(), state: "completed" });
    return { promptId, ...out, reconciled, probe };
  } catch (e: any) {
    if (e instanceof ComfyError && e.code === "CANCELLED") {
      const c = await client.cancelOwned(promptId).catch(err => ({ status: "not_found_or_finished" as const, note: `cancel failed: ${err.message}` }));
      if (c.status === "cancelled_pending") o.journal.put(o.key, { promptId, graphHash, baseUrl: client.baseUrl, submittedAt: Date.now(), state: "cancelled" });
      throw new ComfyError("CANCELLED", `cancelled (${c.status}): ${c.note}`, c);
    }
    if (e instanceof ComfyError && ["JOB_LOST", "EXECUTION_ERROR", "OUT_OF_MEMORY", "STALE_OUTPUT"].includes(e.code)) o.journal.delete(o.key);
    throw e;
  }
}
