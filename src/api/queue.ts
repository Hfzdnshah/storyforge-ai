import crypto from "node:crypto";
import { runWorkflow, validateWorkflow } from "../runtime/index.js";
import { StudioService } from "./service.js";
import { primeComfyForWorkflow } from "./comfyPrime.js";
import { ApiError, conflict, invalid, notFound } from "./errors.js";

interface Job { runId: string; workflowId: string; revision: number; targets: string[]; graph: unknown; continuedFrom?: string }

/** Persistent single-worker queue (concurrency 1 across runs; heavy nodes are additionally serialized inside a run). */
export class RunQueue {
  private jobs: Job[] = []; private current?: Job; private controllers = new Map<string, AbortController>();
  private waiters: Array<() => void> = []; private closed = false; private pumping = false;
  constructor(private svc: StudioService, private projectRoot: string, private policy = { requireApprovals: true, requiredGates: 3, requiredGatesExport: 1 }, private extraServices?: () => Record<string, unknown>) {}

  private setState(id: string, state: string, error?: string, extra: { continuedBy?: string } = {}) {
    this.svc.store.db.prepare("UPDATE queued_run SET state=?, error=COALESCE(?,error), continued_by=COALESCE(?,continued_by), updated_at=? WHERE id=?").run(state, error ?? null, extra.continuedBy ?? null, Date.now(), id);
  }
  /** Validates the graph and queues it. Returns the run id immediately. */
  enqueue(workflowId: string, revision: number | undefined, targets: string[] = [], opts: { graph?: unknown; continuedFrom?: string } = {}) {
    if (this.closed) throw new ApiError(503, "UNAVAILABLE", "server is shutting down");
    const wf = opts.graph ?? this.svc.getWorkflow(workflowId, revision);
    const v = validateWorkflow(wf); if (!v.ok) throw invalid("workflow is not runnable", { issues: v.issues });
    const ids = new Set(v.workflow!.nodes.map(n => n.id)); const bad = targets.filter(t => !ids.has(t));
    if (bad.length) throw invalid(`unknown target node(s): ${bad.join(", ")}`, { targets: bad });
    const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`; const now = Date.now();
    this.svc.store.db.prepare("INSERT INTO queued_run VALUES(?,?,?,?,?,?,?,?,?,?)").run(runId, workflowId, v.workflow!.revision, JSON.stringify(targets), "queued", null, opts.continuedFrom ?? null, null, now, now);
    this.jobs.push({ runId, workflowId, revision: v.workflow!.revision, targets, graph: v.workflow, continuedFrom: opts.continuedFrom });
    this.controllers.set(runId, new AbortController());
    void this.pump();
    return runId;
  }
  owns(runId: string) { return this.controllers.has(runId); }
  /** Cancels a queued or running run owned by this process. */
  cancel(runId: string): "cancelled" | "cancelling" {
    this.svc.runView(runId, false);
    const ctl = this.controllers.get(runId);
    if (!ctl) throw conflict("INVALID_TRANSITION", "run is not active in this server (already finished, waiting for approval, or owned by a previous process)");
    const qi = this.jobs.findIndex(j => j.runId === runId);
    if (qi >= 0) { this.jobs.splice(qi, 1); this.controllers.delete(runId); this.setState(runId, "cancelled", "cancelled before start"); this.notify(); return "cancelled"; }
    ctl.abort(); return "cancelling";
  }
  /** Re-queues the immutable graph snapshot of a waiting run after an approval decision. */
  continueRun(runId: string): string {
    const r = this.svc.store.getRun(runId); if (!r) throw notFound("run", runId);
    const next = this.enqueue(r.workflow_id, undefined, JSON.parse(r.targets ?? "[]"), { graph: JSON.parse(r.graph_json), continuedFrom: runId });
    this.svc.store.db.prepare("UPDATE queued_run SET continued_by=? WHERE id=?").run(next, runId); // may be no row for direct runs
    this.svc.store.db.prepare("INSERT OR IGNORE INTO queued_run VALUES(?,?,?,?,?,?,?,?,?,?)").run(runId, r.workflow_id, r.workflow_revision, r.targets, "done", null, null, next, Date.now(), Date.now());
    return next;
  }
  get depth() { return this.jobs.length + (this.current ? 1 : 0); }
  idle(): Promise<void> { return this.depth === 0 ? Promise.resolve() : new Promise(r => this.waiters.push(r)); }
  private notify() { if (this.depth === 0) { const w = this.waiters; this.waiters = []; w.forEach(f => f()); } }
  async close() { this.closed = true; for (const j of this.jobs) { this.setState(j.runId, "interrupted", "server stopped before start"); this.controllers.delete(j.runId); } this.jobs = []; for (const c of this.controllers.values()) c.abort(); await this.idle(); }

  private async pump() {
    if (this.pumping) return; this.pumping = true;
    try {
      while (this.jobs.length) {
        const job = this.jobs.shift()!; this.current = job; const ctl = this.controllers.get(job.runId)!;
        this.setState(job.runId, "started");
        try {
          await primeComfyForWorkflow(job.graph); // non-fatal; no-op without comfy nodes
          await runWorkflow(job.graph, { dataRoot: this.svc.dataRoot, store: this.svc.store, runId: job.runId, targets: job.targets, signal: ctl.signal, concurrency: 2, approvals: this.svc.approvalsMap(job.workflowId), services: { projectRoot: this.projectRoot, policy: this.policy, ...(this.extraServices?.() ?? {}) } });
          this.setState(job.runId, "done");
        } catch (e: any) { this.setState(job.runId, "failed", String(e?.message ?? e).slice(0, 2000)); }
        finally { this.controllers.delete(job.runId); this.current = undefined; }
      }
    } finally { this.pumping = false; this.notify(); }
  }
}
