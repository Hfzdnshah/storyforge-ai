import crypto from "node:crypto"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { validateWorkflow } from "./validate.js"; import { getNode } from "./registry.js";
import { RunStore } from "./store.js"; import { assetIntact, collectAssets, safeJoin, storeFile } from "./assets.js";
import type { ExecContext, Values, RunEvent, NodeDefinition } from "./types.js";
import type { Workflow, NodeStatus, AssetRef } from "../schema/index.js";

export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as any).filter(k => (v as any)[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
export const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
/** hash that ignores layout (position/viewport/labels) so layout edits never invalidate cache */
export function graphHash(wf: Workflow): string {
  return sha(stable({ nodes: wf.nodes.map(n => ({ id: n.id, type: n.type, version: n.version, params: n.params, disabled: n.disabled })), edges: wf.edges.map(e => ({ f: e.from, t: e.to })) }));
}

export interface RunOptions {
  dataRoot: string; store: RunStore; targets?: string[]; runId?: string;
  concurrency?: number; signal?: AbortSignal; seed?: number;
  approvals?: ExecContext["approvals"]; services?: Record<string, unknown>;
  onEvent?(e: RunEvent): void; noCache?: boolean; log?: (m: string) => void;
}
export interface RunResult { runId: string; status: "succeeded" | "failed" | "cancelled" | "waiting_approval"; nodes: Record<string, { status: NodeStatus; outputs?: Values; error?: string; cacheHit?: boolean; ms?: number }>; outputs: Record<string, Values>; graphHash: string }

export async function runWorkflow(raw: unknown, opts: RunOptions): Promise<RunResult> {
  const v = validateWorkflow(raw);
  if (!v.ok || !v.workflow || !v.order) throw Object.assign(new Error("workflow invalid: " + v.issues.filter(i => i.level === "error").map(i => i.message).join("; ")), { issues: v.issues });
  const wf = v.workflow; const store = opts.store; const root = opts.dataRoot;
  const runId = opts.runId ?? `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const gh = graphHash(wf);
  const byId = new Map(wf.nodes.map(n => [n.id, n]));
  const preds = new Map<string, string[]>(wf.nodes.map(n => [n.id, []]));
  const succs = new Map<string, string[]>(wf.nodes.map(n => [n.id, []]));
  for (const e of wf.edges) { preds.get(e.to.nodeId)!.push(e.from.nodeId); succs.get(e.from.nodeId)!.push(e.to.nodeId); }
  // target closure
  const targets = opts.targets?.length ? opts.targets : (wf.outputs.length ? wf.outputs.map(o => o.nodeId) : wf.nodes.filter(n => !succs.get(n.id)!.length).map(n => n.id));
  for (const t of targets) if (!byId.has(t)) throw new Error(`unknown target node ${t}`);
  const need = new Set<string>(); const st = [...targets];
  while (st.length) { const id = st.pop()!; if (need.has(id)) continue; need.add(id); st.push(...preds.get(id)!); }
  const order = v.order.filter(id => need.has(id));
  const runSeed = opts.seed ?? crypto.randomInt(0, 2 ** 31);
  store.createRun({ id: runId, workflowId: wf.id, revision: wf.revision, graphHash: gh, graphJson: JSON.stringify(wf), targets });
  let seq = 0;
  const emit = (e: Omit<RunEvent, "seq" | "runId" | "at">) => { const ev: RunEvent = { ...e, seq: ++seq, runId, at: Date.now() }; store.addEvent(ev); opts.onEvent?.(ev); };
  const state = new Map<string, { status: NodeStatus; outputs?: Values; error?: string; cacheHit?: boolean; ms?: number }>();
  const setStatus = (id: string, status: NodeStatus, extra: { error?: string; outputs?: Values; cacheHit?: boolean; started?: number; ms?: number; inputHash?: string; cacheKey?: string } = {}) => {
    state.set(id, { status, outputs: extra.outputs, error: extra.error, cacheHit: extra.cacheHit, ms: extra.ms });
    store.upsertNodeRun({ runId, nodeId: id, status, inputHash: extra.inputHash, cacheKey: extra.cacheKey, outputs: extra.outputs, error: extra.error, startedAt: extra.started, finishedAt: ["succeeded","cached","failed","cancelled","skipped","blocked","waiting_approval"].includes(status) ? Date.now() : undefined, attempt: 1, cacheHit: extra.cacheHit });
    emit({ nodeId: id, kind: "node", status, data: { error: extra.error, cacheHit: extra.cacheHit, ms: extra.ms } });
  };
  for (const id of order) setStatus(id, "queued");
  emit({ kind: "run", status: undefined, data: { state: "started", graphHash: gh, targets, runSeed } });

  const sig = opts.signal ?? new AbortController().signal;
  const done = new Set<string>(); const running = new Map<string, Promise<void>>();
  let heavyRunning = false; const limit = opts.concurrency ?? 2;
  const remaining = new Set(order);

  const blockDescendants = (id: string, why: string, as: NodeStatus = "blocked") => {
    const q = [...succs.get(id)!];
    while (q.length) { const m = q.pop()!; if (!remaining.has(m)) continue; remaining.delete(m); setStatus(m, as, { error: why }); q.push(...succs.get(m)!); }
  };

  async function exec(id: string) {
    const n = byId.get(id)!; const def = getNode(n.type, n.version)!;
    const started = Date.now();
    try {
      // gather inputs
      const inputs: Values = {};
      for (const e of wf.edges.filter(e => e.to.nodeId === id)) {
        const src = state.get(e.from.nodeId)!.outputs?.[e.from.port];
        const ip = def.inputs.find(i => i.key === e.to.port)!;
        if (ip.multiple) ((inputs[ip.key] ??= []) as unknown[]).push(src); else inputs[ip.key] = src;
      }
      const params = JSON.parse(JSON.stringify(n.params));
      if (params.seed === -1) params.seed = runSeed;
      const parsedParams = def.paramsSchema.parse(params);
      const inputHash = sha(stable(inputs));
      const cacheable = def.capabilities.cacheable && !def.capabilities.mutates && !opts.noCache;
      const cacheKey = sha(stable({ t: def.type, v: def.version, p: parsedParams, i: inputHash, f: def.fingerprint?.(parsedParams) ?? "" }));
      if (cacheable) {
        const hit = store.getCache(cacheKey) as Values | undefined;
        if (hit) {
          const assets = collectAssets(hit); let ok = true;
          for (const a of assets) if (!(await assetIntact(root, a))) { ok = false; break; }
          if (ok) { setStatus(id, "cached", { outputs: hit, cacheHit: true, inputHash, cacheKey, started, ms: Date.now() - started }); return; }
          store.dropCache(cacheKey);
        }
      }
      setStatus(id, "running", { started, inputHash, cacheKey });
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `sf-${id}-`));
      const ctx: ExecContext = {
        runId, nodeId: id, dataRoot: root, seed: typeof parsedParams?.seed === "number" ? parsedParams.seed : runSeed, signal: sig,
        approvals: opts.approvals ?? {}, services: opts.services ?? {},
        log: m => { emit({ nodeId: id, kind: "log", data: m }); opts.log?.(`[${id}] ${m}`); },
        progress: (f, note) => emit({ nodeId: id, kind: "progress", data: { fraction: f, note } }),
        absPath: a => safeJoin(root, typeof a === "string" ? a : a.path),
        storeFile: (src, o) => storeFile(root, src, o), tmpDir: () => tmp,
        storeBuffer: async (buf, o) => { const p = path.join(tmp, `b-${crypto.randomBytes(4).toString("hex")}.${o.ext}`); fs.writeFileSync(p, buf); return storeFile(root, p, o); },
      };
      let res;
      try { res = await def.execute(ctx, inputs, parsedParams); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
      if (sig.aborted) { setStatus(id, "cancelled", { error: "cancelled" }); return; }
      if ((res as any).__waiting) {
        setStatus(id, "waiting_approval", { error: (res as any).reason, outputs: { __artifactHash: (res as any).artifactHash } as Values, inputHash, cacheKey, started, ms: Date.now() - started });
        return;
      }
      if (cacheable) store.putCache(cacheKey, def.type, res);
      setStatus(id, "succeeded", { outputs: res as Values, inputHash, cacheKey, started, ms: Date.now() - started });
    } catch (err: any) {
      if (sig.aborted) setStatus(id, "cancelled", { error: "cancelled" });
      else setStatus(id, "failed", { error: String(err?.message ?? err), started, ms: Date.now() - started });
    }
  }

  while (remaining.size || running.size) {
    if (sig.aborted) { for (const id of [...remaining]) { remaining.delete(id); setStatus(id, "skipped", { error: "run cancelled" }); } }
    // launch ready nodes
    for (const id of [...remaining]) {
      if (running.size >= limit) break;
      const n = byId.get(id)!;
      const ps = preds.get(id)!;
      const failedPred = ps.find(p => ["failed","blocked","cancelled","skipped","waiting_approval"].includes(state.get(p)?.status ?? ""));
      if (failedPred) { remaining.delete(id); setStatus(id, "blocked", { error: `upstream ${failedPred} is ${state.get(failedPred)!.status}` }); continue; }
      if (!ps.every(p => done.has(p))) continue;
      if (n.disabled) { remaining.delete(id); done.add(id); setStatus(id, "skipped", { error: "disabled" }); continue; }
      const def = getNode(n.type, n.version) as NodeDefinition;
      if (def.heavy && heavyRunning) continue;
      remaining.delete(id);
      if (def.heavy) heavyRunning = true;
      const p = exec(id).finally(() => {
        running.delete(id); if (def.heavy) heavyRunning = false;
        const s = state.get(id)!.status; if (s === "succeeded" || s === "cached") done.add(id);
      });
      running.set(id, p);
    }
    if (running.size) await Promise.race(running.values());
    else if (remaining.size) { // nothing runnable and nothing running: everything left is blocked
      for (const id of [...remaining]) { remaining.delete(id); setStatus(id, "blocked", { error: "upstream not complete" }); }
    }
  }
  const statuses = [...state.values()].map(s => s.status);
  const status: RunResult["status"] = sig.aborted ? "cancelled" : statuses.includes("failed") ? "failed" : statuses.includes("waiting_approval") ? "waiting_approval" : "succeeded";
  store.setRunStatus(runId, status); emit({ kind: "run", data: { state: status } });
  const nodes = Object.fromEntries([...state.entries()]);
  const outputs: Record<string, Values> = {}; for (const t of targets) if (state.get(t)?.outputs) outputs[t] = state.get(t)!.outputs!;
  return { runId, status, nodes, outputs, graphHash: gh };
}
