import fs from "node:fs"; import crypto from "node:crypto"; import path from "node:path";
import { ProviderError, hashOf, sha256, redact, maskId, consentProblem, PLATFORMS, type AccountInfo, type Consent, type MediaDescriptor, type Platform, type PostMetadata, type PublishingProvider, type RemoteStatus, type ValidationResult, type WriteAuth } from "./provider.js";
import { PublishingStore, type Job, type JobStatus, type Rule } from "./store.js";
import { DEFAULT_TZ, parseSchedule, assertFuture, assertTz, localDay, localMinutes, describeLocal } from "./time.js";
import { PLATFORM_RULES, metadataHash as mdHash } from "./metadata.js";

export interface ServiceConfig {
  /** external writes happen only when true AND a valid consent exists. Default false (dry-run). */
  liveWrites?: boolean; defaultTimezone?: string; now?: () => number; dataRoot: string; owner?: string;
  leaseMs?: number; maxAttempts?: number; backoffBaseMs?: number; consentTtlMs?: number; consentTtlMaxMs?: number;
  globalQuietHours?: { start: string; end: string }; globalMaxPerDay?: number; missedSlot?: "manual_review" | "skip";
}
export class PublishingError extends Error { constructor(public code: string, message: string, public detail?: unknown) { super(message); this.name = "PublishingError"; } }
const OWNER_ACTOR_BAD = /^(node|graph|workflow|system|auto):?/i;
const TERMINAL: JobStatus[] = ["published", "canceled", "failed"];
const hhmm = (s: string) => { const m = /^(\d{1,2}):(\d{2})$/.exec(s); if (!m) throw new PublishingError("bad_time", `bad HH:mm: ${s}`); return +m[1] * 60 + +m[2]; };

export class PublishingService {
  store: PublishingStore; cfg: Required<Pick<ServiceConfig, "leaseMs" | "maxAttempts" | "backoffBaseMs" | "consentTtlMs" | "consentTtlMaxMs">> & ServiceConfig;
  private pollCounts = new Map<string, number>();
  constructor(public provider: PublishingProvider, cfg: ServiceConfig, store?: PublishingStore) {
    this.cfg = { leaseMs: 30_000, maxAttempts: 3, backoffBaseMs: 30_000, consentTtlMs: 24 * 3600_000, consentTtlMaxMs: 30 * 24 * 3600_000, ...cfg };
    this.store = store ?? new PublishingStore(cfg.dataRoot, () => this.now());
  }
  now() { return this.cfg.now?.() ?? Date.now(); }
  get live() { return this.cfg.liveWrites === true; }
  get tz() { return this.cfg.defaultTimezone ?? DEFAULT_TZ; }
  private ownerId = `svc_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
  private needActor(actor: string) { if (!actor || OWNER_ACTOR_BAD.test(actor)) throw new PublishingError("bad_actor", `'${actor}' cannot authorize publishing; an owner (or rule:<id> under an owner-signed rule consent) is required`); }
  private job(id: string): Job { const j = this.store.getJob(id); if (!j) throw new PublishingError("not_found", `job ${id} not found`); return j; }
  killSwitch() { return this.store.getSetting("kill_switch") === "1"; }
  setKillSwitch(on: boolean, actor: string) { this.needActor(actor); this.store.setSetting("kill_switch", on ? "1" : "0"); this.store.audit(actor, on ? "kill_switch_on" : "kill_switch_off", null); }

  // ---------- accounts ----------
  async listAccounts(): Promise<AccountInfo[]> { return this.provider.listAccounts(); }

  // ---------- draft ----------
  async createDraft(i: { projectId: string; exportId: string; assetPath: string; media: MediaDescriptor; platform: Platform; accountId: string; metadata: PostMetadata; timezone?: string; scheduledAt?: string; groupId?: string; allowDuplicate?: boolean; actor?: string; ruleId?: string }): Promise<Job> {
    if (!i.accountId) throw new PublishingError("account_required", "target account must be selected explicitly");
    if (!PLATFORMS.includes(i.platform)) throw new PublishingError("bad_platform", `unsupported platform ${i.platform}`);
    if (i.metadata.platform !== i.platform) throw new PublishingError("metadata_mismatch", "metadata platform differs from target platform");
    const tz = i.timezone ?? this.tz; assertTz(tz);
    const abs = path.resolve(this.cfg.dataRoot, i.assetPath); if (!abs.startsWith(path.resolve(this.cfg.dataRoot) + path.sep)) throw new PublishingError("path", "asset path escapes data root");
    if (!fs.existsSync(abs)) throw new PublishingError("asset_missing", "asset file not found");
    const actual = await fileSha(abs); if (actual !== i.media.sha256) throw new PublishingError("asset_hash", "asset sha256 does not match declared hash (immutable approved media required)");
    const accts = await this.provider.listAccounts(); const a = accts.find(x => x.id === i.accountId);
    if (!a) throw new PublishingError("account_unknown", "account is not connected at the provider"); if (a.platform !== i.platform) throw new PublishingError("account_platform", `account is ${a.platform}, not ${i.platform}`);
    let sched: string | null = null; if (i.scheduledAt) { sched = parseSchedule(i.scheduledAt, tz); assertFuture(sched, this.now()); }
    const now = this.now();
    const job: Job = { id: this.store.newId("pj"), projectId: i.projectId, exportId: i.exportId, assetHash: i.media.sha256, assetPath: i.assetPath, mediaJson: JSON.stringify(i.media), platform: i.platform, accountRef: i.accountId, metadata: i.metadata, metadataHash: mdHash(i.metadata), scheduledAtUTC: sched, timezone: tz, status: "draft", provider: this.provider.name, remotePostId: null, attempt: 0, nextAttemptAt: null, idempotencyKey: crypto.randomUUID(), consentId: null, lastError: null, logicalKey: null, visibility: i.metadata.visibility, mediaUrl: null, intentJson: null, intentAt: null, groupId: i.groupId ?? null, ruleId: i.ruleId ?? null, postUrl: null, reconnectRequired: 0, leaseOwner: null, leaseExpiresAt: null, createdAt: now, updatedAt: now, allowDuplicate: i.allowDuplicate ? 1 : 0, note: null };
    this.store.insertJob(job); this.store.audit(i.actor ?? "owner", "draft_created", job.id, { platform: i.platform, account: maskId(i.accountId), exportHash: job.assetHash, metadataHash: job.metadataHash });
    return job;
  }
  /** One draft per destination, same export; one failure never affects others. */
  async createFanout(i: { projectId: string; exportId: string; assetPath: string; media: MediaDescriptor; destinations: Array<{ platform: Platform; accountId: string; metadata: PostMetadata; scheduledAt?: string; timezone?: string }>; actor?: string }) {
    const groupId = this.store.newId("grp"); const out: Array<{ platform: string; job?: Job; error?: string }> = [];
    for (const d of i.destinations) { try { out.push({ platform: d.platform, job: await this.createDraft({ ...i, ...d, groupId }) }); } catch (e: any) { out.push({ platform: d.platform, error: String(e.message) }); } }
    return { groupId, destinations: out };
  }
  updateMetadata(jobId: string, md: PostMetadata, actor: string) {
    this.needActor(actor); const j = this.job(jobId); if (!["draft", "awaiting_consent", "eligible"].includes(j.status)) throw new PublishingError("bad_state", `cannot edit metadata in ${j.status}`);
    if (md.platform !== j.platform) throw new PublishingError("metadata_mismatch", "platform mismatch");
    this.invalidateConsent(j); this.store.update(jobId, { metadata: md, metadataHash: mdHash(md), visibility: md.visibility, status: "draft", consentId: null, logicalKey: null });
    this.store.audit(actor, "metadata_edited", jobId, { metadataHash: mdHash(md) }); return this.job(jobId);
  }
  setSchedule(jobId: string, at: string | null, actor: string, tz?: string) {
    this.needActor(actor); const j = this.job(jobId); if (!["draft", "awaiting_consent", "eligible"].includes(j.status)) throw new PublishingError("bad_state", `cannot change schedule in ${j.status}; use reschedule`);
    const zone = tz ?? j.timezone; assertTz(zone); let sched: string | null = null; if (at) { sched = parseSchedule(at, zone); assertFuture(sched, this.now()); }
    this.invalidateConsent(j); this.store.update(jobId, { scheduledAtUTC: sched, timezone: zone, status: "draft", consentId: null, logicalKey: null });
    this.store.audit(actor, "schedule_set", jobId, { scheduledAtUTC: sched, timezone: zone, local: sched ? describeLocal(sched, zone) : null }); return this.job(jobId);
  }
  private invalidateConsent(j: Job) { if (j.consentId) { this.store.revokeConsent(j.consentId); this.store.audit("system", "consent_revoked", j.id, { consentId: j.consentId, reason: "job changed" }); } }

  // ---------- validation / review / approval ----------
  async validate(jobId: string): Promise<ValidationResult> {
    const j = this.job(jobId); const media = JSON.parse(j.mediaJson) as MediaDescriptor;
    const r = await this.provider.validate({ platform: j.platform as Platform, accountId: j.accountRef, media, metadata: j.metadata, scheduledAtUTC: j.scheduledAtUTC, now: this.now() });
    const accts = await this.provider.listAccounts().catch(() => []); const a = accts.find(x => x.id === j.accountRef);
    if (a && (!a.canPost || a.needsReconnect)) { r.errors.push("account needs reconnect / cannot post"); r.ok = false; }
    if (a?.quota?.remaining === 0) { r.errors.push("plan quota exhausted; blocked (no paid overage without authorization)"); r.ok = false; }
    return { ...r, ok: r.errors.length === 0 };
  }
  async submitForReview(jobId: string): Promise<{ job: Job; validation: ValidationResult }> {
    const j = this.job(jobId); if (j.status !== "draft") throw new PublishingError("bad_state", `submit requires draft, is ${j.status}`);
    const v = await this.validate(jobId); if (!v.ok) { this.store.update(jobId, { lastError: v.errors.join("; ") }); return { job: this.job(jobId), validation: v }; }
    this.store.update(jobId, { status: "awaiting_consent", lastError: null }); this.store.audit("system", "submitted_for_review", jobId, { warnings: v.warnings }); return { job: this.job(jobId), validation: v };
  }
  logicalKeyOf(j: Job) { return hashOf({ a: j.accountRef, p: j.platform, e: j.assetHash, s: j.scheduledAtUTC ?? "now" }); }
  /** Owner approval -> consent bound to exportHash+metadataHash+account+platform+visibility+schedule+expiry. Idempotent per job (duplicate click safe). */
  async approve(jobId: string, o: { actor: string; ttlMs?: number }): Promise<{ job: Job; consent: Consent }> {
    this.needActor(o.actor); let j = this.job(jobId);
    if (j.status === "eligible" && j.consentId) { const c = this.store.getConsent(j.consentId)!; if (!consentProblem(this.authFor(j, c))) return { job: j, consent: c }; }
    if (j.status === "draft") { const r = await this.submitForReview(jobId); if (!r.validation.ok) throw new PublishingError("validation_failed", r.validation.errors.join("; "), r.validation); j = r.job; }
    else if (j.status === "awaiting_consent") { const v = await this.validate(jobId); if (!v.ok) throw new PublishingError("validation_failed", v.errors.join("; "), v); }
    else throw new PublishingError("bad_state", `cannot approve in ${j.status}`);
    if (j.scheduledAtUTC) assertFuture(j.scheduledAtUTC, this.now());
    const ttl = Math.min(o.ttlMs ?? this.cfg.consentTtlMs, this.cfg.consentTtlMaxMs); const now = this.now();
    const c: Consent = { id: this.store.newId("cns"), actor: o.actor, scope: `post:${j.id}`, account: j.accountRef, platform: j.platform, exportHash: j.assetHash, metadataHash: j.metadataHash, visibility: j.visibility, schedule: j.scheduledAtUTC, createdAt: now, expiresAt: now + ttl, revokedAt: null, kind: "post", ruleId: j.ruleId };
    const key = j.allowDuplicate ? `${this.logicalKeyOf(j)}#dup:${j.id}` : this.logicalKeyOf(j);
    try { this.store.tx(() => { this.store.insertConsent(c); this.store.update(jobId, { consentId: c.id, status: "eligible", logicalKey: key }); }); }
    catch (e: any) { if (/UNIQUE/i.test(String(e.message))) throw new PublishingError("duplicate_publish", "an active job already publishes this export to this account/platform at this schedule; set allowDuplicate with explicit owner confirmation", { logicalKey: key }); throw e; }
    this.store.audit(o.actor, "approved", jobId, { consentId: c.id, expiresAt: c.expiresAt, schedule: c.schedule }); return { job: this.job(jobId), consent: c };
  }
  revokeConsent(jobId: string, actor: string) { this.needActor(actor); const j = this.job(jobId); this.invalidateConsent(j); if (["eligible", "awaiting_consent"].includes(j.status)) this.store.update(jobId, { status: "draft", consentId: null, logicalKey: null }); this.store.audit(actor, "consent_revoked_by_owner", jobId); }
  private authFor(j: Job, c: Consent): WriteAuth { return { consent: c, exportHash: j.assetHash, metadataHash: j.metadataHash, account: j.accountRef, platform: j.platform, visibility: j.visibility, schedule: j.scheduledAtUTC, now: this.now() }; }

  // ---------- preflight ----------
  private findRule(j: Job): Rule | undefined { return this.store.listRules().find(r => r.enabled && r.accounts.some(a => a.accountId === j.accountRef && a.platform === j.platform)); }
  private preflight(j: Job): { block?: { code: string; message: string; state?: JobStatus } } {
    if (this.killSwitch()) return { block: { code: "kill_switch", message: "kill switch engaged; nothing is published" } };
    const rule = j.ruleId ? this.store.getRule(j.ruleId) : this.findRule(j);
    if (j.ruleId && !rule?.enabled) return { block: { code: "rule_disabled", message: `rule ${j.ruleId} is disabled` } };
    const when = j.scheduledAtUTC ?? new Date(this.now()).toISOString();
    const quiet = rule?.calendar.quietHours ?? this.cfg.globalQuietHours; const tz = rule?.calendar.timezone ?? j.timezone;
    if (quiet) { const m = localMinutes(when, tz); const s = hhmm(quiet.start), e = hhmm(quiet.end); const inQuiet = s <= e ? m >= s && m < e : m >= s || m < e; if (inQuiet) return { block: { code: "quiet_hours", message: `${describeLocal(when, tz)} falls in quiet hours ${quiet.start}-${quiet.end}`, state: "needs_attention" } }; }
    const max = rule?.maxPerDay ?? this.cfg.globalMaxPerDay; if (max !== undefined) {
      const day = localDay(when, tz); const n = this.store.listJobs({ accountRef: j.accountRef, platform: j.platform }).filter(x => x.id !== j.id && ["scheduled", "uploading", "processing", "published"].includes(x.status) && x.scheduledAtUTC && localDay(x.scheduledAtUTC, tz) === day).length;
      if (n >= max) return { block: { code: "max_per_day", message: `max ${max} posts/day reached for this account on ${day}`, state: "needs_attention" } };
    }
    return {};
  }

  // ---------- publish ----------
  private interval(id: string, owner: string): NodeJS.Timeout { const t = setInterval(() => { this.store.heartbeat(id, owner, this.cfg.leaseMs); }, Math.max(50, this.cfg.leaseMs / 3)); t.unref?.(); return t; }
  async run(jobId: string, o: { actor?: string } = {}): Promise<{ jobId: string; status: JobStatus; dryRun?: boolean; skipped?: string; blocked?: string; requestPreview?: unknown; error?: string }> {
    let j = this.job(jobId); const actor = o.actor ?? "owner";
    const pre = this.preflight(j); if (pre.block) { this.store.audit("system", "blocked", jobId, pre.block); if (pre.block.state && j.status !== pre.block.state && j.status === "eligible") this.store.update(jobId, { status: pre.block.state, lastError: pre.block.message }); return { jobId, status: this.job(jobId).status, blocked: pre.block.code }; }
    if (j.status !== "eligible") return { jobId, status: j.status, skipped: `status is ${j.status}` };
    const c = j.consentId ? this.store.getConsent(j.consentId) : undefined; const prob = c ? consentProblem(this.authFor(j, c), this.now()) : "no consent";
    if (prob) { this.store.update(jobId, { status: "awaiting_consent", lastError: `consent invalid: ${prob}`, consentId: null, logicalKey: null }); this.store.audit("system", "consent_block", jobId, { problem: prob }); return { jobId, status: "awaiting_consent", blocked: "consent" }; }
    const auth = this.authFor(j, c!);
    // asset integrity: bytes must still match approved hash
    const abs = path.resolve(this.cfg.dataRoot, j.assetPath!); let ok = false; try { ok = (await fileSha(abs)) === j.assetHash; } catch { /* missing */ }
    if (!ok) { this.store.update(jobId, { status: "needs_attention", lastError: "asset changed or missing after approval (hash mismatch)" }); this.store.audit("system", "asset_hash_mismatch", jobId); return { jobId, status: "needs_attention", blocked: "asset_hash" }; }
    if (j.scheduledAtUTC && Date.parse(j.scheduledAtUTC) < this.now() + 30_000) {
      if ((this.cfg.missedSlot ?? "manual_review") === "skip") { this.store.update(jobId, { status: "canceled", lastError: "missed slot skipped by policy" }); this.store.audit("system", "missed_slot_skipped", jobId); return { jobId, status: "canceled", blocked: "missed_slot" }; }
      this.store.update(jobId, { status: "needs_attention", lastError: "scheduled time passed before submission; manual review required" }); this.store.audit("system", "missed_slot_review", jobId); return { jobId, status: "needs_attention", blocked: "missed_slot" };
    }
    if (!this.live) { // DRY-RUN: no upload, no remote call
      const r = await this.provider.scheduleOrPublish({ idempotencyKey: j.idempotencyKey, accountId: j.accountRef, platform: j.platform as Platform, mediaUrl: "dry-run://not-uploaded", metadata: j.metadata, scheduledAtUTC: j.scheduledAtUTC, timezone: j.timezone, auth });
      this.store.audit(actor, "dry_run", jobId, { preview: summarizePreview(r.requestPreview) }); return { jobId, status: "eligible", dryRun: true, requestPreview: scrubPreview(r.requestPreview) };
    }
    const owner = `${this.ownerId}:${crypto.randomBytes(3).toString("hex")}`;
    if (!this.store.claim(jobId, owner, this.cfg.leaseMs)) return { jobId, status: this.job(jobId).status, skipped: "leased by another worker" };
    const hb = this.interval(jobId, owner);
    try {
      j = this.job(jobId); if (j.status !== "eligible") return { jobId, status: j.status, skipped: `status is ${j.status}` }; // duplicate click lost the race
      this.store.update(jobId, { status: "uploading", attempt: j.attempt + 1, lastError: null, nextAttemptAt: null });
      this.store.audit(actor, "publish_started", jobId, { attempt: j.attempt + 1, account: maskId(j.accountRef) });
      if (!j.mediaUrl) { this.store.audit("system", "intent_upload", jobId); const media = JSON.parse(j.mediaJson) as MediaDescriptor;
        const up = await this.provider.uploadMedia({ filePath: abs, filename: `${j.assetHash.slice(0, 12)}.mp4`, mime: media.mime, sha256: j.assetHash, auth }); this.store.update(jobId, { mediaUrl: up.publicUrl }); j = this.job(jobId); }
      // outbound intent persisted BEFORE the API call
      this.store.update(jobId, { intentJson: JSON.stringify({ key: j.idempotencyKey, platform: j.platform, account: j.accountRef, schedule: j.scheduledAtUTC, caption: j.metadata.caption, metadataHash: j.metadataHash }), intentAt: this.now() });
      this.store.audit("system", "intent_publish", jobId, { idempotencyKey: j.idempotencyKey });
      const res = await this.provider.scheduleOrPublish({ idempotencyKey: j.idempotencyKey, accountId: j.accountRef, platform: j.platform as Platform, mediaUrl: j.mediaUrl!, metadata: j.metadata, scheduledAtUTC: j.scheduledAtUTC, timezone: j.timezone, auth });
      if (res.dryRun) { this.store.update(jobId, { status: "eligible" }); return { jobId, status: "eligible" as JobStatus, dryRun: true }; }
      this.store.update(jobId, { remotePostId: res.remotePostId ?? null });
      this.applyRemote(jobId, { remotePostId: res.remotePostId!, state: res.state ?? "scheduled", url: res.url });
      this.store.audit("system", "remote_accepted", jobId, { remote: maskId(res.remotePostId ?? ""), state: res.state });
      return { jobId, status: this.job(jobId).status };
    } catch (e: any) { return await this.handleRunError(jobId, e); }
    finally { clearInterval(hb); this.store.release(jobId, owner); }
  }
  private async handleRunError(jobId: string, e: any) {
    const j = this.job(jobId); const msg = redact(String(e?.message ?? e)); const kind = e instanceof ProviderError ? e.kind : "permanent";
    const set = (status: JobStatus, extra: Partial<Job> = {}) => { this.store.update(jobId, { status, lastError: msg, ...extra }); this.store.audit("system", `run_${kind}`, jobId, { error: msg, status }); return { jobId, status, error: msg }; };
    switch (kind) {
      case "ambiguous": return await this.resolveAmbiguous(jobId, msg);
      case "transient": case "rate_limited": { if (j.attempt >= this.cfg.maxAttempts) return set("failed", { note: "retries exhausted" }); const wait = e.opts?.retryAfterMs ?? this.cfg.backoffBaseMs * 2 ** (j.attempt - 1); return set("eligible", { nextAttemptAt: this.now() + wait }); }
      case "auth": return set("needs_attention", { reconnectRequired: 1, note: "reconnect the account at the provider" });
      case "quota": return set("needs_attention", { note: "quota_blocked: plan limit or payment required; no paid action taken" });
      case "unauthorized_write": return set("awaiting_consent", { consentId: null, logicalKey: null });
      case "blocked_dry_run": return set("eligible");
      case "permanent_media": return set("failed", { note: "media rejected (permanent)" });
      default: return set("failed");
    }
  }
  /** timeout/unknown outcome: reconcile remote records, never blind-resend. */
  private async resolveAmbiguous(jobId: string, msg: string) {
    const j = this.job(jobId); this.store.audit("system", "ambiguous_outcome", jobId, { error: msg });
    try { const f = await this.provider.reconcile({ idempotencyKey: j.idempotencyKey, accountId: j.accountRef, platform: j.platform as Platform, scheduledAtUTC: j.scheduledAtUTC, caption: j.metadata.caption });
      if (f) { this.store.update(jobId, { remotePostId: f.remotePostId }); this.applyRemote(jobId, f); this.store.audit("system", "reconciled_found", jobId, { remote: maskId(f.remotePostId) }); return { jobId, status: this.job(jobId).status }; }
    } catch (e: any) { msg += `; reconcile failed: ${redact(String(e.message))}`; }
    this.store.update(jobId, { status: "needs_attention", lastError: `ambiguous: ${msg}. Not found remotely; verify in the provider, then retry (same idempotency key).`, note: "ambiguous_timeout" });
    return { jobId, status: "needs_attention" as JobStatus, error: msg };
  }
  /** Independent per-destination execution. A failure in one never retries or alters the others. */
  async runMany(jobIds: string[], o: { actor?: string } = {}) { const rs = await Promise.allSettled(jobIds.map(id => this.run(id, o))); return rs.map((r, i) => r.status === "fulfilled" ? r.value : { jobId: jobIds[i], status: this.job(jobIds[i]).status, error: redact(String((r as any).reason?.message ?? r.reason)) }); }

  // ---------- remote state ----------
  private applyRemote(jobId: string, s: RemoteStatus) {
    const patch: Partial<Job> = {}; let status: JobStatus; let note: string | null | undefined;
    switch (s.state) {
      case "scheduled": status = "scheduled"; break; case "uploading": status = "uploading"; break; case "processing": status = "processing"; break;
      case "published": status = "published"; patch.postUrl = s.url ?? null; if (!s.url) note = "published; provider returned no URL"; break;
      case "draft_delivered": status = "needs_attention"; note = "draft delivered to the creator's TikTok inbox; owner must finish posting in TikTok. Not public."; break;
      case "failed": status = "failed"; patch.lastError = s.error ?? "remote failed"; break; case "cancelled": status = "canceled"; break;
      case "pending_approval": status = "needs_attention"; note = "remote post awaits approval at the provider"; break; default: status = "needs_attention"; note = `remote state ${s.state}`;
    }
    if (s.errorCategory === "auth_expired") patch.reconnectRequired = 1;
    this.store.update(jobId, { ...patch, status, remotePostId: s.remotePostId, ...(note !== undefined ? { note } : {}) });
  }
  async poll(jobId: string): Promise<Job> {
    const j = this.job(jobId); if (!j.remotePostId) return j;
    try { const s = await this.provider.getStatus(j.remotePostId); this.applyRemote(jobId, s); this.store.audit("system", "polled", jobId, { state: s.state }); }
    catch (e: any) { const k = e instanceof ProviderError ? e.kind : "x"; if (k === "auth") this.store.update(jobId, { reconnectRequired: 1, lastError: redact(e.message), status: "needs_attention" }); else this.store.update(jobId, { lastError: redact(String(e.message)) }); }
    const n = (this.pollCounts.get(jobId) ?? 0) + 1; this.pollCounts.set(jobId, n); this.store.update(jobId, { nextAttemptAt: this.now() + Math.min(15_000 * 2 ** n, 600_000) });
    return this.job(jobId);
  }
  /** poll everything that is due. */
  async pollDue() { const now = this.now(); const due = this.store.listJobs().filter(j => j.remotePostId && ["scheduled", "uploading", "processing"].includes(j.status) && (j.nextAttemptAt ?? 0) <= now); for (const j of due) await this.poll(j.id); return due.length; }
  /** retry transient-failed local jobs whose backoff elapsed */
  async runDue() { const now = this.now(); const due = this.store.listJobs({ status: "eligible" }).filter(j => j.nextAttemptAt && j.nextAttemptAt <= now); return this.runMany(due.map(j => j.id)); }

  async reconcile(jobId: string): Promise<Job> {
    const j = this.job(jobId);
    if (j.remotePostId) return this.poll(jobId);
    if (!j.intentAt) { this.store.audit("system", "reconcile_noop", jobId); return j; }
    const f = await this.provider.reconcile({ idempotencyKey: j.idempotencyKey, accountId: j.accountRef, platform: j.platform as Platform, scheduledAtUTC: j.scheduledAtUTC, caption: j.metadata.caption });
    if (f) { this.store.update(jobId, { remotePostId: f.remotePostId }); this.applyRemote(jobId, f); this.store.audit("system", "reconciled_found", jobId, { remote: maskId(f.remotePostId) }); }
    else { this.store.update(jobId, { status: "needs_attention", lastError: "intent recorded but no remote post found; verify at provider before retrying", note: "ambiguous_timeout" }); this.store.audit("system", "reconciled_not_found", jobId); }
    return this.job(jobId);
  }
  /** owner-confirmed resend after reconcile found nothing. Reuses the SAME idempotency key (provider dedupes within its window). */
  async retry(jobId: string, o: { actor: string; confirmNotPostedRemotely?: boolean }) {
    this.needActor(o.actor); const j = this.job(jobId);
    if (!["failed", "needs_attention"].includes(j.status)) throw new PublishingError("bad_state", `retry requires failed/needs_attention, is ${j.status}`);
    if (j.remotePostId) { // retry only the failed remote destination via provider retry, never recreate
      if (!this.provider.retry) throw new PublishingError("unsupported", "provider cannot retry a remote post");
      const c = this.freshAuth(j, o.actor); const s = await this.provider.retry(j.remotePostId, c); this.applyRemote(jobId, s); this.store.audit(o.actor, "remote_retry", jobId); return this.job(jobId);
    }
    if (j.intentAt && !o.confirmNotPostedRemotely) { const f = await this.reconcile(jobId); if (f.remotePostId) return f; throw new PublishingError("confirm_required", "an earlier request had an unknown outcome and no remote post was found; pass confirmNotPostedRemotely after verifying at the provider"); }
    const { consent } = await this.reapprove(j, o.actor); this.store.update(jobId, { status: "eligible", attempt: 0, nextAttemptAt: null, lastError: null, note: null, reconnectRequired: 0, consentId: consent.id }); this.store.audit(o.actor, "retry_requested", jobId);
    return this.job(jobId);
  }
  private async reapprove(j: Job, actor: string) { const c = j.consentId ? this.store.getConsent(j.consentId) : undefined; if (c && !consentProblem(this.authFor(j, c), this.now())) return { consent: c }; const now = this.now(); const n: Consent = { id: this.store.newId("cns"), actor, scope: `post:${j.id}`, account: j.accountRef, platform: j.platform, exportHash: j.assetHash, metadataHash: j.metadataHash, visibility: j.visibility, schedule: j.scheduledAtUTC, createdAt: now, expiresAt: now + this.cfg.consentTtlMs, revokedAt: null, kind: "post" }; this.store.insertConsent(n); return { consent: n }; }
  private freshAuth(j: Job, actor: string): WriteAuth { const now = this.now(); const c: Consent = { id: this.store.newId("cns"), actor, scope: `op:${j.id}`, account: j.accountRef, platform: j.platform, exportHash: j.assetHash, metadataHash: j.metadataHash, visibility: j.visibility, schedule: j.scheduledAtUTC, createdAt: now, expiresAt: now + 5 * 60_000, revokedAt: null, kind: "post" }; this.store.insertConsent(c); return this.authFor(j, c); }

  // ---------- cancel / reschedule / pause ----------
  async cancel(jobId: string, o: { actor: string }): Promise<{ job: Job; remoteCancelFailed?: boolean; error?: string }> {
    this.needActor(o.actor); const j = this.job(jobId);
    if (j.status === "published") throw new PublishingError("bad_state", "published posts cannot be canceled; unpublish at the provider");
    if (j.status === "canceled") return { job: j };
    if (j.remotePostId && this.live) {
      try { await this.provider.cancel(j.remotePostId, this.freshAuth(j, o.actor)); }
      catch (e: any) { const msg = redact(String(e.message)); this.store.update(jobId, { status: "needs_attention", lastError: `cancel failed: ${msg}. Remote post ${maskId(j.remotePostId)} may still publish.`, note: "cancel_failed" }); this.store.audit(o.actor, "cancel_failed", jobId, { error: msg }); return { job: this.job(jobId), remoteCancelFailed: true, error: msg }; }
    } else if (j.remotePostId && !this.live) { this.store.audit(o.actor, "cancel_blocked_dry_run", jobId); return { job: this.job(jobId), remoteCancelFailed: true, error: "dry-run: remote post exists but liveWrites is off; cannot cancel remotely" }; }
    this.invalidateConsent(j); this.store.update(jobId, { status: "canceled", logicalKey: null, lastError: null, note: null }); this.store.audit(o.actor, "canceled", jobId, { remote: j.remotePostId ? maskId(j.remotePostId) : null }); return { job: this.job(jobId) };
  }
  /** Reschedule = (cancel remote if any) + new schedule, back to draft: requires fresh approval because consent is bound to the schedule. */
  async reschedule(jobId: string, at: string, o: { actor: string; timezone?: string }): Promise<Job> {
    this.needActor(o.actor); const j = this.job(jobId); const caps = this.provider.capabilities();
    if (j.remotePostId) {
      if (!caps.supportsCancel) throw new PublishingError("unsupported", "provider cannot cancel remote scheduled posts, so it cannot reschedule them");
      if (!["scheduled", "needs_attention", "failed"].includes(j.status)) throw new PublishingError("bad_state", `cannot reschedule in ${j.status}`);
      const r = await this.cancel(jobId, { actor: o.actor }); if (r.remoteCancelFailed) throw new PublishingError("remote_cancel_failed", r.error ?? "remote cancel failed; schedule unchanged", r);
      this.store.update(jobId, { status: "draft", remotePostId: null, mediaUrl: j.mediaUrl, idempotencyKey: crypto.randomUUID(), intentJson: null, intentAt: null, attempt: 0, postUrl: null, note: "rescheduled", logicalKey: null });
    }
    return this.setSchedule(jobId, at, o.actor, o.timezone);
  }

  // ---------- rules / auto ----------
  saveRule(r: Partial<Rule> & { id: string; accounts: Rule["accounts"] }, o: { actor: string; expectedRevision?: number }): Rule {
    this.needActor(o.actor); const ex = this.store.getRule(r.id);
    if (ex && o.expectedRevision !== ex.revision) throw new PublishingError("revision_conflict", `rule is at revision ${ex.revision}`);
    const rule: Rule = { id: r.id, enabled: ex?.enabled ?? false, revision: (ex?.revision ?? 0) + 1, workflowRevision: r.workflowRevision ?? ex?.workflowRevision ?? null, accounts: r.accounts, calendar: r.calendar ?? ex?.calendar ?? { timezone: this.tz }, maxPerDay: r.maxPerDay ?? ex?.maxPerDay ?? 1, policy: r.policy ?? ex?.policy ?? { visibility: "private", mode: "guided", missedSlot: "manual_review" }, budget: r.budget ?? ex?.budget ?? { maxPaidUsd: 0 }, consentScope: r.consentScope ?? ex?.consentScope ?? null, updatedAt: this.now() };
    this.store.putRule(rule); this.store.audit(o.actor, "rule_saved", null, { id: r.id, revision: rule.revision, enabled: rule.enabled }); return rule;   // default OFF: enabling is a separate explicit call
  }
  async setRuleEnabled(id: string, enabled: boolean, o: { actor: string; expectedRevision: number }): Promise<{ rule: Rule; stopped?: Array<{ jobId: string; status: string; remoteCancelFailed?: boolean; error?: string }> }> {
    this.needActor(o.actor); const r = this.store.getRule(id); if (!r) throw new PublishingError("not_found", "rule not found"); if (r.revision !== o.expectedRevision) throw new PublishingError("revision_conflict", `rule is at revision ${r.revision}`);
    this.store.putRule({ ...r, enabled, revision: r.revision + 1, updatedAt: this.now() }); this.store.audit(o.actor, enabled ? "rule_enabled" : "rule_disabled", null, { id });
    let stopped; if (!enabled) stopped = await this.stopOwnedJobs(id, o.actor); return { rule: this.store.getRule(id)!, stopped };
  }
  /** Disable/pause: cancel every non-terminal job owned by the rule, reconciling remote ones; report failures. */
  async stopOwnedJobs(ruleId: string, actor: string) {
    const out: Array<{ jobId: string; status: string; remoteCancelFailed?: boolean; error?: string }> = [];
    for (const j of this.store.listJobs().filter(x => x.ruleId === ruleId && !["published", "canceled"].includes(x.status))) { const r = await this.cancel(j.id, { actor }); out.push({ jobId: j.id, status: r.job.status, remoteCancelFailed: r.remoteCancelFailed, error: r.error }); }
    return out;
  }
  createRuleConsent(o: { ruleId: string; actor: string; account: string; platform: string; visibility: string; ttlMs: number }): Consent {
    this.needActor(o.actor); const r = this.store.getRule(o.ruleId); if (!r) throw new PublishingError("not_found", "rule not found"); const now = this.now();
    const c: Consent = { id: this.store.newId("cns"), actor: o.actor, scope: `rule:${o.ruleId}`, account: o.account, platform: o.platform, exportHash: "*", metadataHash: "*", visibility: o.visibility, schedule: null, createdAt: now, expiresAt: now + Math.min(o.ttlMs, this.cfg.consentTtlMaxMs), revokedAt: null, kind: "rule", ruleId: o.ruleId };
    this.store.insertConsent(c); this.store.audit(o.actor, "rule_consent", null, { ruleId: o.ruleId, expiresAt: c.expiresAt }); return c;
  }
  /** Auto mode: only under enabled auto rule + valid rule consent + platform allowing unattended publishing. Otherwise stop at review (or draft upload where the platform offers it). */
  async autoRun(jobId: string): Promise<{ jobId: string; outcome: "published_or_scheduled" | "stopped_at_review" | "dry_run"; reason?: string; result?: unknown }> {
    const j = this.job(jobId); const stop = (reason: string) => { this.store.audit("rule", "auto_stopped_at_review", jobId, { reason }); return { jobId, outcome: "stopped_at_review" as const, reason }; };
    const rule = j.ruleId ? this.store.getRule(j.ruleId) : undefined;
    if (!rule || !rule.enabled) return stop("no enabled rule owns this job");
    if (rule.policy.mode !== "auto") return stop("rule is in guided mode: per-post approval required");
    if (!rule.accounts.some(a => a.accountId === j.accountRef && a.platform === j.platform)) return stop("account/platform outside rule scope");
    if (rule.policy.visibility !== j.visibility) return stop("visibility outside rule scope");
    const rc = this.store.listConsents("rule").find(c => c.ruleId === rule.id && !c.revokedAt && c.expiresAt > this.now() && c.account === j.accountRef && c.platform === j.platform && c.visibility === j.visibility);
    if (!rc) return stop("no valid owner rule consent (missing, expired, revoked or different scope)");
    const caps = PLATFORM_RULES[j.platform as Platform];
    if (!caps.autoPublishAllowed && j.visibility !== "draft") return stop(`${j.platform} requires post-level consent; unattended publishing is not allowed. Use visibility 'draft' (inbox upload) or approve manually`);
    if (j.status === "draft") { const r = await this.submitForReview(jobId); if (!r.validation.ok) return stop("validation failed: " + r.validation.errors.join("; ")); }
    const a = await this.approve(jobId, { actor: `rule-owner:${rc.actor}`, ttlMs: 15 * 60_000 }); void a;
    const res = await this.run(jobId, { actor: `rule:${rule.id}` }); return { jobId, outcome: res.dryRun ? "dry_run" : "published_or_scheduled", result: res };
  }

  // ---------- startup recovery ----------
  async recover(): Promise<Array<{ jobId: string; action: string; status: JobStatus }>> {
    const out: Array<{ jobId: string; action: string; status: JobStatus }> = []; const now = this.now();
    for (const j of this.store.listJobs()) {
      const stale = !j.leaseExpiresAt || j.leaseExpiresAt <= now;
      if (["uploading", "processing"].includes(j.status) && stale) {
        if (j.remotePostId) { const p = await this.poll(j.id); out.push({ jobId: j.id, action: "polled", status: p.status }); }
        else if (j.intentAt) { const p = await this.reconcile(j.id); out.push({ jobId: j.id, action: "reconciled", status: p.status }); }
        else { this.store.update(j.id, { status: "eligible", leaseOwner: null, leaseExpiresAt: null }); out.push({ jobId: j.id, action: "requeued_before_intent", status: "eligible" }); }
      } else if (j.status === "eligible" && j.scheduledAtUTC && Date.parse(j.scheduledAtUTC) < now) {
        const pol = this.store.getRule(j.ruleId ?? "")?.policy.missedSlot ?? this.cfg.missedSlot ?? "manual_review"; const st: JobStatus = pol === "skip" ? "canceled" : "needs_attention";
        this.store.update(j.id, { status: st, lastError: "slot missed during downtime; policy: " + pol }); this.store.audit("system", "missed_slot", j.id, { policy: pol }); out.push({ jobId: j.id, action: "missed_slot", status: st });
      }
    }
    return out;
  }

  // ---------- views (no secrets) ----------
  view(j: Job) { return { id: j.id, projectId: j.projectId, exportId: j.exportId, assetHash: j.assetHash, platform: j.platform, account: maskId(j.accountRef), accountRef: j.accountRef, status: j.status, scheduledAtUTC: j.scheduledAtUTC, timezone: j.timezone, scheduledLocal: j.scheduledAtUTC ? describeLocal(j.scheduledAtUTC, j.timezone) : null, metadataHash: j.metadataHash, visibility: j.visibility, remotePostId: j.remotePostId ? maskId(j.remotePostId) : null, postUrl: j.postUrl, attempt: j.attempt, nextAttemptAt: j.nextAttemptAt, consentId: j.consentId, lastError: j.lastError ? redact(j.lastError) : null, note: j.note, reconnectRequired: !!j.reconnectRequired, groupId: j.groupId, ruleId: j.ruleId, dryRunDefault: !this.live, provider: j.provider }; }
}
function fileSha(p: string): Promise<string> { return new Promise((res, rej) => { const h = crypto.createHash("sha256"); fs.createReadStream(p).on("data", d => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej); }); }
function scrubPreview(p: any) { return p ? JSON.parse(redact(JSON.stringify(p))) : p; }
function summarizePreview(p: any) { return { path: p?.path, platforms: p?.body?.platforms?.map((x: any) => x.platform) }; }
export { sha256 as _sha, mdHash as _mdHash };
