import { DatabaseSync } from "node:sqlite"; import fs from "node:fs"; import path from "node:path";
import type { RunEvent, NodeRunRecord } from "./types.js";

export class RunStore {
  db: DatabaseSync;
  constructor(public dataRoot: string) {
    fs.mkdirSync(dataRoot, { recursive: true });
    this.db = new DatabaseSync(path.join(dataRoot, "storyforge.db"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS run(id TEXT PRIMARY KEY, workflow_id TEXT, workflow_revision INTEGER, graph_hash TEXT, graph_json TEXT, targets TEXT, status TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS node_run(run_id TEXT, node_id TEXT, status TEXT, input_hash TEXT, cache_key TEXT, outputs TEXT, error TEXT, started_at INTEGER, finished_at INTEGER, attempt INTEGER, external_job_id TEXT, cache_hit INTEGER, PRIMARY KEY(run_id,node_id), FOREIGN KEY(run_id) REFERENCES run(id));
      CREATE TABLE IF NOT EXISTS run_event(run_id TEXT, seq INTEGER, node_id TEXT, kind TEXT, status TEXT, data TEXT, at INTEGER, PRIMARY KEY(run_id,seq), FOREIGN KEY(run_id) REFERENCES run(id));
      CREATE TABLE IF NOT EXISTS cache_entry(cache_key TEXT PRIMARY KEY, node_type TEXT, outputs TEXT, created_at INTEGER);
      CREATE TABLE IF NOT EXISTS workflow(id TEXT PRIMARY KEY, name TEXT, revision INTEGER, json TEXT, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS workflow_revision(id TEXT, revision INTEGER, json TEXT, saved_at INTEGER, PRIMARY KEY(id,revision));
      CREATE TABLE IF NOT EXISTS approval(id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, node_id TEXT, artifact_hash TEXT, decision TEXT, actor TEXT, at INTEGER);
    `);
  }
  createRun(r: { id: string; workflowId: string; revision: number; graphHash: string; graphJson: string; targets: string[] }) {
    const now = Date.now();
    this.db.prepare("INSERT INTO run VALUES(?,?,?,?,?,?,?,?,?)").run(r.id, r.workflowId, r.revision, r.graphHash, r.graphJson, JSON.stringify(r.targets), "running", now, now);
  }
  setRunStatus(id: string, status: string) { this.db.prepare("UPDATE run SET status=?, updated_at=? WHERE id=?").run(status, Date.now(), id); }
  getRun(id: string): any { return this.db.prepare("SELECT * FROM run WHERE id=?").get(id); }
  upsertNodeRun(n: NodeRunRecord) {
    this.db.prepare("INSERT OR REPLACE INTO node_run VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(n.runId, n.nodeId, n.status, n.inputHash ?? null, n.cacheKey ?? null, n.outputs ? JSON.stringify(n.outputs) : null, n.error ?? null, n.startedAt ?? null, n.finishedAt ?? null, n.attempt, n.externalJobId ?? null, n.cacheHit ? 1 : 0);
  }
  nodeRuns(runId: string): any[] { return this.db.prepare("SELECT * FROM node_run WHERE run_id=?").all(runId); }
  addEvent(e: RunEvent) { this.db.prepare("INSERT INTO run_event VALUES(?,?,?,?,?,?,?)").run(e.runId, e.seq, e.nodeId ?? null, e.kind, e.status ?? null, e.data === undefined ? null : JSON.stringify(e.data), e.at); }
  events(runId: string, after = 0): any[] { return this.db.prepare("SELECT * FROM run_event WHERE run_id=? AND seq>? ORDER BY seq").all(runId, after); }
  getCache(key: string): any | undefined { const r: any = this.db.prepare("SELECT outputs FROM cache_entry WHERE cache_key=?").get(key); return r ? JSON.parse(r.outputs) : undefined; }
  putCache(key: string, type: string, outputs: unknown) { this.db.prepare("INSERT OR REPLACE INTO cache_entry VALUES(?,?,?,?)").run(key, type, JSON.stringify(outputs), Date.now()); }
  dropCache(key: string) { this.db.prepare("DELETE FROM cache_entry WHERE cache_key=?").run(key); }
  addApproval(runId: string, nodeId: string, hash: string, decision: string, actor: string) { this.db.prepare("INSERT INTO approval(run_id,node_id,artifact_hash,decision,actor,at) VALUES(?,?,?,?,?,?)").run(runId, nodeId, hash, decision, actor, Date.now()); }
  approvalsFor(workflowId: string): any[] { return this.db.prepare("SELECT a.* FROM approval a JOIN run r ON r.id=a.run_id WHERE r.workflow_id=? ORDER BY a.id").all(workflowId); }
  /** mark runs left in 'running' by a dead process as interrupted */
  recoverInterrupted(): number {
    const n = this.db.prepare("UPDATE run SET status='failed', updated_at=? WHERE status='running'").run(Date.now()).changes as number;
    this.db.exec("UPDATE node_run SET status='failed', error='interrupted: process exited during execution' WHERE status IN ('running','queued')");
    return n;
  }
}
