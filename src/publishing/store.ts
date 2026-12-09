import { DatabaseSync } from "node:sqlite"; import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto";
import type { Consent, PostMetadata } from "./provider.js";

export const JOB_STATUSES = ["draft", "awaiting_consent", "eligible", "scheduled", "uploading", "processing", "published", "failed", "needs_attention", "canceled"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
/** statuses that hold the logical publish key */
export const KEY_HOLDING: JobStatus[] = ["eligible", "scheduled", "uploading", "processing", "published", "needs_attention", "awaiting_consent", "failed"];

export interface Job {
  id: string; projectId: string; exportId: string; assetHash: string; assetPath: string | null; mediaJson: string; platform: string; accountRef: string;
  metadata: PostMetadata; metadataHash: string; scheduledAtUTC: string | null; timezone: string; status: JobStatus; provider: string;
  remotePostId: string | null; attempt: number; nextAttemptAt: number | null; idempotencyKey: string; consentId: string | null; lastError: string | null;
  logicalKey: string | null; visibility: string; mediaUrl: string | null; intentJson: string | null; intentAt: number | null; groupId: string | null; ruleId: string | null;
  postUrl: string | null; reconnectRequired: number; leaseOwner: string | null; leaseExpiresAt: number | null; createdAt: number; updatedAt: number; allowDuplicate: number; note: string | null;
}
const COLS: Array<[keyof Job, string]> = [["id", "id"], ["projectId", "project_id"], ["exportId", "export_id"], ["assetHash", "asset_hash"], ["assetPath", "asset_path"], ["mediaJson", "media_json"], ["platform", "platform"], ["accountRef", "account_ref"], ["metadata", "metadata_json"], ["metadataHash", "metadata_hash"], ["scheduledAtUTC", "scheduled_at_utc"], ["timezone", "timezone"], ["status", "status"], ["provider", "provider"], ["remotePostId", "remote_post_id"], ["attempt", "attempt"], ["nextAttemptAt", "next_attempt_at"], ["idempotencyKey", "idempotency_key"], ["consentId", "consent_id"], ["lastError", "last_error"], ["logicalKey", "logical_key"], ["visibility", "visibility"], ["mediaUrl", "media_url"], ["intentJson", "intent_json"], ["intentAt", "intent_at"], ["groupId", "group_id"], ["ruleId", "rule_id"], ["postUrl", "post_url"], ["reconnectRequired", "reconnect_required"], ["leaseOwner", "lease_owner"], ["leaseExpiresAt", "lease_expires_at"], ["createdAt", "created_at"], ["updatedAt", "updated_at"], ["allowDuplicate", "allow_duplicate"], ["note", "note"]];
const toRow = (j: Partial<Job>) => { const o: Record<string, any> = {}; for (const [k, c] of COLS) if (k in j) o[c] = k === "metadata" ? JSON.stringify(j.metadata) : (j as any)[k] ?? null; return o; };
const fromRow = (r: any): Job => { const j: any = {}; for (const [k, c] of COLS) j[k] = k === "metadata" ? JSON.parse(r[c]) : r[c]; return j; };

export interface Rule { id: string; enabled: boolean; revision: number; workflowRevision: number | null; accounts: Array<{ accountId: string; platform: string }>; calendar: { timezone: string; quietHours?: { start: string; end: string }; slots?: string[] }; maxPerDay: number; policy: { visibility: string; mode: "guided" | "auto"; missedSlot: "manual_review" | "skip" }; budget: { maxPaidUsd: number }; consentScope: string | null; updatedAt: number }

export class PublishingStore {
  db: DatabaseSync;
  constructor(public dataRoot: string, private nowFn: () => number = Date.now) {
    fs.mkdirSync(dataRoot, { recursive: true });
    this.db = new DatabaseSync(path.join(dataRoot, "storyforge.db"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS publishing_job(id TEXT PRIMARY KEY, project_id TEXT, export_id TEXT, asset_hash TEXT NOT NULL, asset_path TEXT, media_json TEXT, platform TEXT NOT NULL, account_ref TEXT NOT NULL, metadata_json TEXT NOT NULL, metadata_hash TEXT NOT NULL, scheduled_at_utc TEXT, timezone TEXT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL, remote_post_id TEXT, attempt INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER, idempotency_key TEXT NOT NULL, consent_id TEXT, last_error TEXT, logical_key TEXT, visibility TEXT, media_url TEXT, intent_json TEXT, intent_at INTEGER, group_id TEXT, rule_id TEXT, post_url TEXT, reconnect_required INTEGER DEFAULT 0, lease_owner TEXT, lease_expires_at INTEGER, created_at INTEGER, updated_at INTEGER, allow_duplicate INTEGER DEFAULT 0, note TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS ux_publishing_logical ON publishing_job(logical_key) WHERE logical_key IS NOT NULL AND status NOT IN ('canceled');
      CREATE INDEX IF NOT EXISTS ix_publishing_status ON publishing_job(status, scheduled_at_utc);
      CREATE TABLE IF NOT EXISTS consent(id TEXT PRIMARY KEY, actor TEXT NOT NULL, scope TEXT NOT NULL, account TEXT NOT NULL, platform TEXT NOT NULL, export_hash TEXT NOT NULL, metadata_hash TEXT NOT NULL, visibility TEXT NOT NULL, schedule TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, kind TEXT DEFAULT 'post', rule_id TEXT);
      CREATE TABLE IF NOT EXISTS rule(id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1, workflow_revision INTEGER, accounts TEXT, calendar TEXT, max_per_day INTEGER, policy TEXT, budget TEXT, consent_scope TEXT, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, job_id TEXT, data TEXT);
      CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TABLE IF NOT EXISTS publishing_setting(key TEXT PRIMARY KEY, value TEXT);`);
  }
  now() { return this.nowFn(); }
  close() { this.db.close(); }
  tx<T>(fn: () => T): T { this.db.exec("BEGIN IMMEDIATE"); try { const r = fn(); this.db.exec("COMMIT"); return r; } catch (e) { try { this.db.exec("ROLLBACK"); } catch {} throw e; } }
  newId(p: string) { return `${p}_${crypto.randomBytes(8).toString("hex")}`; }

  audit(actor: string, action: string, jobId: string | null, data: unknown = {}) { this.db.prepare("INSERT INTO audit_log(at,actor,action,job_id,data) VALUES(?,?,?,?,?)").run(this.now(), actor, action, jobId, JSON.stringify(data)); }
  auditLog(jobId?: string): Array<{ id: number; at: number; actor: string; action: string; jobId: string | null; data: any }> {
    const rows = (jobId ? this.db.prepare("SELECT * FROM audit_log WHERE job_id=? ORDER BY id").all(jobId) : this.db.prepare("SELECT * FROM audit_log ORDER BY id").all()) as any[];
    return rows.map(r => ({ id: r.id, at: r.at, actor: r.actor, action: r.action, jobId: r.job_id, data: JSON.parse(r.data ?? "{}") }));
  }

  insertJob(j: Job) { const o = toRow(j); const k = Object.keys(o); this.db.prepare(`INSERT INTO publishing_job(${k.join(",")}) VALUES(${k.map(() => "?").join(",")})`).run(...k.map(c => o[c])); }
  getJob(id: string): Job | undefined { const r = this.db.prepare("SELECT * FROM publishing_job WHERE id=?").get(id); return r ? fromRow(r) : undefined; }
  listJobs(f: { status?: string; accountRef?: string; platform?: string; groupId?: string; from?: string; to?: string } = {}): Job[] {
    const w: string[] = []; const a: any[] = [];
    if (f.status) { w.push("status=?"); a.push(f.status); } if (f.accountRef) { w.push("account_ref=?"); a.push(f.accountRef); } if (f.platform) { w.push("platform=?"); a.push(f.platform); } if (f.groupId) { w.push("group_id=?"); a.push(f.groupId); }
    if (f.from) { w.push("scheduled_at_utc>=?"); a.push(f.from); } if (f.to) { w.push("scheduled_at_utc<?"); a.push(f.to); }
    return (this.db.prepare(`SELECT * FROM publishing_job ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY COALESCE(scheduled_at_utc,'9999'), created_at`).all(...a) as any[]).map(fromRow);
  }
  update(id: string, patch: Partial<Job>) { const o = toRow({ ...patch, updatedAt: this.now() }); const k = Object.keys(o); this.db.prepare(`UPDATE publishing_job SET ${k.map(c => `${c}=?`).join(",")} WHERE id=?`).run(...k.map(c => o[c]), id); }

  /** Transactional lease claim. Returns true only to the single winner while a lease is live. */
  claim(id: string, owner: string, leaseMs: number): boolean {
    return this.tx(() => { const now = this.now(); const r = this.db.prepare("UPDATE publishing_job SET lease_owner=?, lease_expires_at=?, updated_at=? WHERE id=? AND (lease_owner IS NULL OR lease_expires_at<=? OR lease_owner=?)").run(owner, now + leaseMs, now, id, now, owner); return Number(r.changes) === 1; });
  }
  heartbeat(id: string, owner: string, leaseMs: number): boolean { const now = this.now(); const r = this.db.prepare("UPDATE publishing_job SET lease_expires_at=? WHERE id=? AND lease_owner=? AND lease_expires_at>?").run(now + leaseMs, id, owner, now); return Number(r.changes) === 1; }
  release(id: string, owner: string) { this.db.prepare("UPDATE publishing_job SET lease_owner=NULL, lease_expires_at=NULL WHERE id=? AND lease_owner=?").run(id, owner); }

  insertConsent(c: Consent) { this.db.prepare("INSERT INTO consent(id,actor,scope,account,platform,export_hash,metadata_hash,visibility,schedule,created_at,expires_at,revoked_at,kind,rule_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(c.id, c.actor, c.scope, c.account, c.platform, c.exportHash, c.metadataHash, c.visibility, c.schedule ?? null, c.createdAt, c.expiresAt, c.revokedAt ?? null, c.kind ?? "post", c.ruleId ?? null); }
  getConsent(id: string): Consent | undefined { const r: any = this.db.prepare("SELECT * FROM consent WHERE id=?").get(id); return r && { id: r.id, actor: r.actor, scope: r.scope, account: r.account, platform: r.platform, exportHash: r.export_hash, metadataHash: r.metadata_hash, visibility: r.visibility, schedule: r.schedule, createdAt: r.created_at, expiresAt: r.expires_at, revokedAt: r.revoked_at, kind: r.kind, ruleId: r.rule_id }; }
  revokeConsent(id: string) { this.db.prepare("UPDATE consent SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(this.now(), id); }
  listConsents(kind?: string): Consent[] { const rows = (kind ? this.db.prepare("SELECT id FROM consent WHERE kind=?").all(kind) : this.db.prepare("SELECT id FROM consent").all()) as any[]; return rows.map(r => this.getConsent(r.id)!); }

  getRule(id: string): Rule | undefined { const r: any = this.db.prepare("SELECT * FROM rule WHERE id=?").get(id); return r && { id: r.id, enabled: !!r.enabled, revision: r.revision, workflowRevision: r.workflow_revision, accounts: JSON.parse(r.accounts), calendar: JSON.parse(r.calendar), maxPerDay: r.max_per_day, policy: JSON.parse(r.policy), budget: JSON.parse(r.budget), consentScope: r.consent_scope, updatedAt: r.updated_at }; }
  listRules(): Rule[] { return (this.db.prepare("SELECT id FROM rule ORDER BY id").all() as any[]).map(r => this.getRule(r.id)!); }
  putRule(r: Rule) { this.db.prepare("INSERT INTO rule(id,enabled,revision,workflow_revision,accounts,calendar,max_per_day,policy,budget,consent_scope,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,revision=excluded.revision,workflow_revision=excluded.workflow_revision,accounts=excluded.accounts,calendar=excluded.calendar,max_per_day=excluded.max_per_day,policy=excluded.policy,budget=excluded.budget,consent_scope=excluded.consent_scope,updated_at=excluded.updated_at").run(r.id, r.enabled ? 1 : 0, r.revision, r.workflowRevision, JSON.stringify(r.accounts), JSON.stringify(r.calendar), r.maxPerDay, JSON.stringify(r.policy), JSON.stringify(r.budget), r.consentScope, r.updatedAt); }

  getSetting(k: string): string | undefined { const r: any = this.db.prepare("SELECT value FROM publishing_setting WHERE key=?").get(k); return r?.value; }
  setSetting(k: string, v: string) { this.db.prepare("INSERT INTO publishing_setting(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, v); }
}
