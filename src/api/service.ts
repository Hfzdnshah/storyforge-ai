import { platformFit, type FitMedia, type FitText } from "../publishing/fit.js";
import crypto from "node:crypto"; import fs from "node:fs"; import path from "node:path";
import { z } from "zod";
import { RunStore, validateWorkflow, graphHash, collectAssets, listNodes, getNode, safeJoin, type Issue } from "../runtime/index.js";
import { Workflow, type AssetRef } from "../schema/index.js";
import { compileCreatorWorkflow, CreatorBrief, type CreatorOptions } from "../creator/template.js";
import { applySceneOps, SceneEdit, SceneEditError } from "../creator/edit.js";
import { ApiError, conflict, invalid, notFound } from "./errors.js";
import { sanitizeWorkflow, WORKFLOW_TOP_KEYS } from "./sanitize.js";
import { zodToJsonSchema } from "./jsonschema.js";

export type StoredWorkflow = Workflow & { meta?: object };
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
export const WorkflowPatch = z.object({
  expectedRevision: z.number().int().min(1),
  name: z.string().min(1).max(200).optional(), nodes: z.array(z.unknown()).optional(), edges: z.array(z.unknown()).optional(), outputs: z.array(z.unknown()).optional(),
  viewport: z.unknown().optional(), groups: z.array(z.unknown()).optional(), annotations: z.array(z.unknown()).optional(), customized: z.boolean().optional(),
}).strict();

const j = (s: string | null | undefined) => (s ? JSON.parse(s) : undefined);

export class StudioService {
  constructor(public store: RunStore, public dataRoot: string) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS queued_run(id TEXT PRIMARY KEY, workflow_id TEXT, revision INTEGER, targets TEXT, state TEXT, error TEXT, continued_from TEXT, continued_by TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS creator_project(id TEXT PRIMARY KEY, workflow_id TEXT UNIQUE, brief TEXT, created_at INTEGER);
    `);
  }

  // ---------- workflows ----------
  private parseStored(raw: unknown, forceId?: string): StoredWorkflow {
    const p = Workflow.safeParse(raw);
    if (!p.success) throw invalid("workflow schema invalid", { issues: p.error.issues.map(i => ({ path: i.path.join("."), message: i.message })) });
    const wf: StoredWorkflow = { ...p.data, ...(forceId ? { id: forceId } : {}) };
    const meta = (raw as any)?.meta; if (meta && typeof meta === "object" && JSON.stringify(meta).length <= 16000) wf.meta = meta;
    return wf;
  }
  private row(id: string): any { return this.store.db.prepare("SELECT * FROM workflow WHERE id=?").get(id); }
  private persist(wf: StoredWorkflow, isNew: boolean) {
    const json = JSON.stringify(wf), now = Date.now(); const db = this.store.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (isNew) db.prepare("INSERT INTO workflow VALUES(?,?,?,?,?)").run(wf.id, wf.name, wf.revision, json, now);
      else db.prepare("UPDATE workflow SET name=?, revision=?, json=?, updated_at=? WHERE id=?").run(wf.name, wf.revision, json, now, wf.id);
      db.prepare("INSERT INTO workflow_revision VALUES(?,?,?,?)").run(wf.id, wf.revision, json, now);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }
  private rejectSecrets(raw: unknown) {
    const { stripped } = sanitizeWorkflow(raw, false);
    if (stripped.length) throw invalid("workflow params contain secret-looking keys or values; secrets must never be stored in graphs", { stripped });
  }
  listWorkflows() {
    const rows = this.store.db.prepare("SELECT w.id,w.name,w.revision,w.updated_at,w.json,c.id AS pid FROM workflow w LEFT JOIN creator_project c ON c.workflow_id=w.id ORDER BY w.updated_at DESC").all() as any[];
    return rows.map(r => { const wf = JSON.parse(r.json); return { id: r.id, name: r.name, revision: r.revision, updatedAt: r.updated_at, customized: !!wf.customized, creatorProjectId: r.pid ?? undefined, nodeCount: wf.nodes.length }; });
  }
  getWorkflow(id: string, revision?: number): StoredWorkflow {
    if (revision !== undefined) { const r: any = this.store.db.prepare("SELECT json FROM workflow_revision WHERE id=? AND revision=?").get(id, revision); if (!r) throw notFound("workflow revision", `${id}@${revision}`); return JSON.parse(r.json); }
    const r = this.row(id); if (!r) throw notFound("workflow", id); return JSON.parse(r.json);
  }
  listRevisions(id: string) { this.getWorkflow(id); return (this.store.db.prepare("SELECT revision,saved_at FROM workflow_revision WHERE id=? ORDER BY revision DESC").all(id) as any[]).map(r => ({ revision: r.revision, savedAt: r.saved_at })); }
  createWorkflow(raw: unknown): StoredWorkflow {
    this.rejectSecrets(raw);
    const wf = this.parseStored(raw);
    if (this.row(wf.id)) throw conflict("CONFLICT", `workflow ${wf.id} already exists`);
    wf.revision = 1; this.persist(wf, true); return wf;
  }
  patchWorkflow(id: string, rawBody: unknown): { workflow: StoredWorkflow; issues: Issue[] } {
    const b = WorkflowPatch.safeParse(rawBody);
    if (!b.success) throw invalid("invalid patch body", { issues: b.error.issues.map(i => ({ path: i.path.join("."), message: i.message })) });
    const cur = this.getWorkflow(id);
    if (b.data.expectedRevision !== cur.revision) throw conflict("STALE_REVISION", `workflow is at revision ${cur.revision}, you edited revision ${b.data.expectedRevision}; reload and re-apply`, { currentRevision: cur.revision, expectedRevision: b.data.expectedRevision });
    const { expectedRevision: _e, ...fields } = b.data;
    const nextRaw: any = { ...cur, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)), id, revision: cur.revision + 1, customized: cur.customized };
    this.rejectSecrets(nextRaw);
    const next = this.parseStored(nextRaw, id); next.revision = cur.revision + 1;
    if (cur.meta && !next.meta) next.meta = cur.meta;
    const linked = this.creatorProjectForWorkflow(id);
    // never silently overwritten: a creator-linked graph edited beyond layout is flagged and the flag is sticky
    if (b.data.customized === true || (linked && graphHash(cur as Workflow) !== graphHash(next))) next.customized = true;
    this.persist(next, false);
    return { workflow: next, issues: validateWorkflow(next).issues };
  }
  importWorkflow(raw: unknown): { workflow: StoredWorkflow; stripped: ReturnType<typeof sanitizeWorkflow>["stripped"]; issues: Issue[] } {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("workflow JSON must be an object");
    const unknown = Object.keys(raw).filter(k => !WORKFLOW_TOP_KEYS.includes(k));
    if (unknown.length) throw invalid(`unknown top-level keys: ${unknown.join(", ")}`, { unknownKeys: unknown });
    const { workflow: clean, stripped } = sanitizeWorkflow(raw, true);
    const v = validateWorkflow(clean);
    if (!v.ok) throw invalid("workflow failed strict validation", { issues: v.issues });
    const wf = this.parseStored(clean, `wf_${crypto.randomBytes(5).toString("hex")}`); wf.revision = 1; delete (wf as any).customized;
    this.persist(wf, true);
    return { workflow: wf, stripped, issues: v.issues };
  }
  exportWorkflow(id: string, revision?: number) {
    const wf = this.getWorkflow(id, revision); const { workflow, stripped } = sanitizeWorkflow(wf, true);
    return { workflow, stripped };
  }
  validate(id: string, revision?: number) { const wf = this.getWorkflow(id, revision); const v = validateWorkflow(wf); return { ok: v.ok, issues: v.issues, order: v.order, graphHash: v.workflow ? graphHash(v.workflow) : undefined, revision: wf.revision }; }

  nodeTypes() {
    return listNodes().map(d => ({
      type: d.type, version: d.version, label: d.label, category: d.category, description: d.description,
      inputs: d.inputs, outputs: d.outputs, capabilities: d.capabilities, heavy: !!d.heavy, approval: !!d.approval,
      available: !d.unavailable, ...(d.unavailable ? { unavailable: d.unavailable } : {}),
      paramsSchema: zodToJsonSchema(d.paramsSchema),
    }));
  }

  // ---------- creator ----------
  creatorProjectForWorkflow(workflowId: string): string | undefined { return (this.store.db.prepare("SELECT id FROM creator_project WHERE workflow_id=?").get(workflowId) as any)?.id; }
  createCreatorProject(rawBrief: unknown, opts: CreatorOptions = {}) {
    const b = CreatorBrief.safeParse(rawBrief);
    if (!b.success) throw invalid("invalid creator brief", { issues: b.error.issues.map(i => ({ path: i.path.join("."), message: i.message })) });
    let wf; try { wf = compileCreatorWorkflow(b.data, opts); } catch (e: any) { throw invalid(String(e.message ?? e)); }
    const v = validateWorkflow(wf); if (!v.ok) throw invalid("compiled creator graph is invalid (is the style installed?)", { issues: v.issues });
    this.persist(wf, true);
    const pid = `proj_${crypto.randomBytes(5).toString("hex")}`;
    this.store.db.prepare("INSERT INTO creator_project VALUES(?,?,?,?)").run(pid, wf.id, JSON.stringify({ ...b.data, script: undefined, opts }), Date.now());
    return { projectId: pid, workflowId: wf.id, revision: wf.revision, heuristic: wf.meta.heuristic, workflow: wf };
  }
  /** Wizard re-compile. Refuses (409) when the graph was customized; never overwrites silently. */
  updateCreatorProject(pid: string, rawBrief: unknown, expectedRevision: number) {
    const p: any = this.store.db.prepare("SELECT * FROM creator_project WHERE id=?").get(pid); if (!p) throw notFound("creator project", pid);
    const cur = this.getWorkflow(p.workflow_id);
    if (cur.customized) throw conflict("CUSTOMIZED_WORKFLOW", "this workflow was customized in Node Studio; the wizard will not overwrite it. Create a new project or edit the graph directly.", { workflowId: cur.id });
    if (expectedRevision !== cur.revision) throw conflict("STALE_REVISION", `workflow is at revision ${cur.revision}`, { currentRevision: cur.revision });
    const b = CreatorBrief.safeParse(rawBrief); if (!b.success) throw invalid("invalid creator brief", { issues: b.error.issues.map(i => ({ path: i.path.join("."), message: i.message })) });
    const old = j(p.brief) ?? {};
    const wf = compileCreatorWorkflow(b.data, { ...(old.opts ?? {}), id: cur.id }); wf.revision = cur.revision + 1;
    this.persist(wf, false); this.store.db.prepare("UPDATE creator_project SET brief=? WHERE id=?").run(JSON.stringify({ ...b.data, script: undefined, opts: old.opts }), pid);
    return { projectId: pid, workflowId: wf.id, revision: wf.revision, heuristic: wf.meta.heuristic };
  }
  /**
   * Creator-mode scene edits (narration, trim, order, regenerate, audio level). Only the script node and ambient bed params change, so
   * this does NOT flag the graph as customized; the revision bump alone makes earlier approvals stale. Same optimistic revision check as PATCH.
   */
  editCreatorScenes(pid: string, rawBody: unknown) {
    const p: any = this.store.db.prepare("SELECT * FROM creator_project WHERE id=?").get(pid); if (!p) throw notFound("creator project", pid);
    const b = SceneEdit.safeParse(rawBody); if (!b.success) throw invalid("invalid scene edit", { issues: b.error.issues.map(i => ({ path: i.path.join("."), message: i.message })) });
    const cur = this.getWorkflow(p.workflow_id);
    if (b.data.expectedRevision !== cur.revision) throw conflict("STALE_REVISION", `workflow is at revision ${cur.revision}, you edited revision ${b.data.expectedRevision}; reload and re-apply`, { currentRevision: cur.revision, expectedRevision: b.data.expectedRevision });
    let edited; try { edited = applySceneOps(cur as Workflow, b.data.ops); } catch (e) { if (e instanceof SceneEditError) throw (e.code === "NO_SCRIPT_NODE" ? conflict("CUSTOMIZED_WORKFLOW", e.message) : invalid(e.message, { code: e.code })); throw e; }
    const next = this.parseStored({ ...edited, id: cur.id, revision: cur.revision + 1, customized: cur.customized }, cur.id); next.revision = cur.revision + 1;
    const v = validateWorkflow(next); if (!v.ok) throw invalid("edited graph failed validation", { issues: v.issues });
    this.persist(next, false);
    return { projectId: pid, workflowId: next.id, revision: next.revision, workflow: next, issues: v.issues };
  }
  getCreatorProject(pid: string) {
    const p: any = this.store.db.prepare("SELECT * FROM creator_project WHERE id=?").get(pid); if (!p) throw notFound("creator project", pid);
    const workflow = this.getWorkflow(p.workflow_id);
    const latest = this.latestRun(p.workflow_id);
    return { projectId: pid, workflowId: p.workflow_id, createdAt: p.created_at, customized: !!workflow.customized, workflow, latestRun: latest ? this.runView(latest) : null, artifacts: this.artifactsOfWorkflow(p.workflow_id), pendingApprovals: latest ? this.pendingApprovals(latest) : [] };
  }

  /** Ids of workflows whose style node uses `styleId` (a custom style in use must not be deleted from under a project). */
  workflowsUsingStyle(styleId: string): string[] {
    return (this.store.db.prepare("SELECT id, json FROM workflow").all() as any[]).filter(r => { try { return (JSON.parse(r.json).nodes ?? []).some((n: any) => n.type === "core.style_preset" && n.params?.styleId === styleId); } catch { return false; } }).map(r => String(r.id));
  }
  /** Starting values for a publish draft: the series episode's caption and hashtags when the project is an episode, else the project's own title and idea. Read-only. */
  publishDefaults(pid: string) {
    const p = this.getCreatorProject(pid); const meta: any = (p.workflow as any).meta ?? {}; const language = meta.language === "ms" ? "ms" : "en";
    try {
      const e: any = this.store.db.prepare("SELECT e.number, e.title, e.metadata, s.name AS series FROM series_episode e JOIN series s ON s.id=e.series_id WHERE e.project_id=?").get(pid);
      if (e) { const m = JSON.parse(e.metadata); return { source: "series" as const, series: String(e.series), episode: Number(e.number), title: String(e.title), summary: String(m.description || e.title), hashtags: (m.hashtags ?? []) as string[], language }; }
    } catch { /* no series tables yet */ }
    return { source: "project" as const, title: String(meta.title ?? ""), summary: String(meta.idea ?? meta.title ?? ""), hashtags: [] as string[], language };
  }
  /** Does this project's video fit TikTok / Instagram / YouTube Shorts? Uses the rendered final file when there is one, otherwise the plan (flagged estimated). */
  platformFit(pid: string) {
    const p = this.getCreatorProject(pid); const meta: any = (p.workflow as any).meta ?? {};
    const fin = p.artifacts.find((a: any) => a.nodeId === "final_mux" && a.asset.mime.startsWith("video/"))?.asset;
    let media: FitMedia;
    if (fin) media = { durationMs: fin.durationMs, width: fin.width, height: fin.height, sizeBytes: fin.size };
    else { const tl: any = (p.workflow.nodes.find(n => n.id === "timeline")?.params) ?? {}; const sc: any = (p.workflow.nodes.find(n => n.id === "script")?.params as any)?.script; const fps = Number(tl.fps) || 30; const k = Number(meta.finalScale) || 1;
      media = { durationMs: sc?.totalFrames ? Math.round(sc.totalFrames / fps * 1000) : undefined, width: Math.round(1080 * k), height: Math.round(1920 * k), estimated: true }; }
    let text: FitText = {}; try { const e: any = this.store.db.prepare("SELECT metadata FROM series_episode WHERE project_id=?").get(pid); if (e) { const m = JSON.parse(e.metadata); text = { caption: m.description, hashtags: m.hashtags }; } } catch { /* no series tables yet */ }
    return { projectId: pid, rendered: !!fin, platforms: platformFit(media, text) };
  }
  // ---------- runs ----------
  latestRun(workflowId: string): string | undefined {
    const a: any = this.store.db.prepare("SELECT id, created_at FROM run WHERE workflow_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(workflowId);
    const q: any = this.store.db.prepare("SELECT id, created_at FROM queued_run WHERE workflow_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(workflowId);
    if (a && q) return q.created_at > a.created_at ? q.id : a.id; return (q ?? a)?.id;
  }
  listRuns(workflowId?: string, limit = 50) {
    const rows = this.store.db.prepare(`SELECT id FROM (SELECT id, created_at FROM run ${workflowId ? "WHERE workflow_id=?" : ""} UNION SELECT id, created_at FROM queued_run ${workflowId ? "WHERE workflow_id=?" : ""}) ORDER BY created_at DESC LIMIT ?`).all(...(workflowId ? [workflowId, workflowId] : []), limit) as any[];
    return rows.map(r => this.runView(r.id, false));
  }
  runView(id: string, withNodes = true) {
    const r: any = this.store.getRun(id); const q: any = this.store.db.prepare("SELECT * FROM queued_run WHERE id=?").get(id);
    if (!r && !q) throw notFound("run", id);
    const nodes = r ? this.store.nodeRuns(id).map(n => ({ nodeId: n.node_id, status: n.status, error: n.error ?? undefined, cacheHit: !!n.cache_hit, startedAt: n.started_at ?? undefined, finishedAt: n.finished_at ?? undefined, inputHash: n.input_hash ?? undefined, cacheKey: n.cache_key ?? undefined, artifactHash: j(n.outputs)?.__artifactHash })) : [];
    const interrupted = nodes.some(n => n.error?.startsWith("interrupted:")) || q?.state === "interrupted";
    let status: string = r?.status ?? (q.state === "queued" || q.state === "started" ? "queued" : q.state === "cancelled" ? "cancelled" : "failed");
    if (r && q?.state === "cancelled") status = "cancelled";
    return {
      id, workflowId: r?.workflow_id ?? q.workflow_id, revision: r?.workflow_revision ?? q.revision, status, interrupted: interrupted || undefined,
      graphHash: r?.graph_hash, targets: j(r?.targets) ?? j(q?.targets) ?? [], createdAt: r?.created_at ?? q.created_at, updatedAt: r?.updated_at ?? q.updated_at,
      error: q?.error ?? undefined, continuedFrom: q?.continued_from ?? undefined, continuedBy: q?.continued_by ?? undefined,
      ...(withNodes ? { nodes } : {}),
    };
  }
  pendingApprovals(runId: string) {
    return this.store.nodeRuns(runId).filter(n => n.status === "waiting_approval").map(n => ({ nodeId: n.node_id, artifactHash: j(n.outputs)?.__artifactHash, reason: n.error }));
  }
  nodeDetail(runId: string, nodeId: string) {
    this.runView(runId, false);
    const n = this.store.nodeRuns(runId).find(x => x.node_id === nodeId); if (!n) throw notFound("node run", `${runId}/${nodeId}`);
    const events = this.store.events(runId, 0).filter(e => e.node_id === nodeId).slice(-200).map(this.eventView);
    return { runId, nodeId, status: n.status, error: n.error ?? undefined, cacheHit: !!n.cache_hit, inputHash: n.input_hash ?? undefined, cacheKey: n.cache_key ?? undefined, startedAt: n.started_at ?? undefined, finishedAt: n.finished_at ?? undefined, outputs: j(n.outputs), assets: collectAssets(j(n.outputs) ?? {}), events };
  }
  eventView = (e: any) => ({ seq: e.seq, runId: e.run_id, nodeId: e.node_id ?? undefined, kind: e.kind, status: e.status ?? undefined, data: j(e.data), at: e.at });
  events(runId: string, after = 0) { this.runView(runId, false); return this.store.events(runId, after).map(this.eventView); }
  artifactsOfWorkflow(workflowId: string) {
    const rid: any = this.store.db.prepare("SELECT id FROM run WHERE workflow_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(workflowId); if (!rid) return [];
    const out: Array<{ nodeId: string; asset: AssetRef }> = []; const seen = new Set<string>();
    for (const n of this.store.nodeRuns(rid.id)) { if (!["succeeded", "cached"].includes(n.status)) continue; for (const a of collectAssets(j(n.outputs) ?? {})) { const k = `${n.node_id}:${a.sha256}`; if (!seen.has(k)) { seen.add(k); out.push({ nodeId: n.node_id, asset: a }); } } }
    return out;
  }
  /** Latest approve/reject per node across a workflow's runs. Binding to artifact hash is enforced by the approval nodes themselves. */
  approvalsMap(workflowId: string) {
    const m: Record<string, { artifactHash: string; decision: "approve" | "reject" }> = {};
    for (const a of this.store.approvalsFor(workflowId)) m[a.node_id] = { artifactHash: a.artifact_hash, decision: a.decision };
    return m;
  }

  // ---------- assets ----------
  findAsset(sha: string): { abs: string; mime: string; size: number } {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new ApiError(400, "BAD_REQUEST", "asset id must be a 64-char lowercase hex sha256");
    const dir = safeJoin(this.dataRoot, path.join("artifacts", sha.slice(0, 2)));
    let f: string | undefined; try { f = fs.readdirSync(dir).find(n => n.startsWith(sha + ".")); } catch { /* none */ }
    if (!f) throw notFound("asset", sha);
    const abs = safeJoin(dir, f); const st = fs.statSync(abs);
    const MIME: Record<string, string> = { mp4: "video/mp4", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", wav: "audio/wav", mp3: "audio/mpeg", srt: "text/plain; charset=utf-8", json: "application/json", webm: "video/webm" };
    return { abs, mime: MIME[path.extname(f).slice(1).toLowerCase()] ?? "application/octet-stream", size: st.size };
  }

  // ---------- recovery ----------
  recover(): { interruptedRuns: string[] } {
    const ids = (this.store.db.prepare("SELECT id FROM run WHERE status='running'").all() as any[]).map(r => r.id);
    for (const id of ids) { const seq = (this.store.db.prepare("SELECT COALESCE(MAX(seq),0) m FROM run_event WHERE run_id=?").get(id) as any).m; this.store.addEvent({ seq: seq + 1, runId: id, kind: "run", data: { state: "interrupted", note: "process exited during execution; nothing re-queued automatically" }, at: Date.now() }); }
    this.store.recoverInterrupted();
    this.store.db.prepare("UPDATE queued_run SET state='interrupted', error='interrupted: server restarted before the run finished', updated_at=? WHERE state IN ('queued','started')").run(Date.now());
    return { interruptedRuns: ids };
  }
}
export { getNode, TERMINAL };
