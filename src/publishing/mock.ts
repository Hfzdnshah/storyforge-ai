// Deterministic in-memory provider with injectable faults. Behaviour mirrors the ZernioProvider write-gating so service tests are meaningful.
import { ProviderError, PLATFORMS, consentProblem, type AccountInfo, type MediaDescriptor, type Platform, type PostMetadata, type ProviderCapabilities, type PublishRequest, type PublishResult, type PublishingProvider, type ReconcileQuery, type RemoteState, type RemoteStatus, type UploadRequest, type UploadResult, type ValidationResult, type WriteAuth } from "./provider.js";
import { PLATFORM_RULES, validateAgainstRules } from "./metadata.js";

export interface MockFaults {
  /** the request is ACCEPTED remotely but the client sees a timeout (ambiguous). count = how many times */
  timeoutAfterAccept?: number; /** request never reaches remote, client sees timeout */ timeoutBeforeAccept?: number;
  tokenExpired?: boolean; failPlatforms?: Platform[]; cancelFails?: boolean; quotaExhausted?: boolean; uploadRejected?: boolean; transient?: number; rateLimit?: number;
}
export interface MockRemote { id: string; idempotencyKey: string; accountId: string; platform: Platform; metadata: PostMetadata; mediaUrl: string; scheduledAtUTC: string | null; state: RemoteState; url?: string; error?: string; createdAt: number }
export interface MockOptions { liveWrites?: boolean; accounts?: AccountInfo[]; faults?: MockFaults; supportsReschedule?: boolean; supportsCancel?: boolean; supportsIdempotencyKey?: boolean; now?: () => number }

export const mockAccount = (id: string, platform: string, extra: Partial<AccountInfo> = {}): AccountInfo => ({ id, platform, username: `${platform}_user`, active: true, canPost: true, needsReconnect: false, issues: [], lastCheckedAt: new Date(0).toISOString(), ...extra });

export class MockProvider implements PublishingProvider {
  readonly name = "mock";
  remotes = new Map<string, MockRemote>(); calls: Array<{ op: string; at: number; detail?: unknown }> = []; uploads = 0; private seq = 0;
  faults: MockFaults;
  constructor(public opts: MockOptions = {}) { this.faults = { ...(opts.faults ?? {}) }; }
  private now() { return this.opts.now?.() ?? Date.now(); }
  private log(op: string, detail?: unknown) { this.calls.push({ op, at: this.now(), detail }); }
  private gate(auth: WriteAuth | undefined, what: string) {
    if (!this.opts.liveWrites) throw new ProviderError("blocked_dry_run", `${what}: dry-run`);
    if (!auth) throw new ProviderError("unauthorized_write", `${what}: consent required`);
    const p = consentProblem(auth, this.now()); if (p) throw new ProviderError("unauthorized_write", `${what}: ${p}`);
    if (this.faults.tokenExpired) throw new ProviderError("auth", "token expired; reconnect required", { httpStatus: 401 });
  }
  async listAccounts(): Promise<AccountInfo[]> { this.log("listAccounts"); if (this.faults.tokenExpired) throw new ProviderError("auth", "token expired", { httpStatus: 401 }); return this.opts.accounts ?? []; }
  capabilities(): ProviderCapabilities { return { provider: "mock", platforms: PLATFORMS.map(p => PLATFORM_RULES[p]), supportsSchedule: true, supportsCancel: this.opts.supportsCancel ?? true, supportsReschedule: this.opts.supportsReschedule ?? false, supportsIdempotencyKey: this.opts.supportsIdempotencyKey ?? true, supportsRetry: true, supportsList: true, quotaVisible: true }; }
  async validate(i: { platform: Platform; accountId: string; media: MediaDescriptor; metadata: PostMetadata; scheduledAtUTC: string | null; now?: number }): Promise<ValidationResult> {
    const r = validateAgainstRules(i.platform, i.media, i.metadata);
    const acct = (this.opts.accounts ?? []).find(a => a.id === i.accountId);
    if (!acct) r.errors.push("account not found at provider"); else { if (acct.platform !== i.platform) r.errors.push(`account is ${acct.platform}, not ${i.platform}`); if (!acct.canPost || acct.needsReconnect) r.errors.push("account cannot post (reconnect required)"); }
    if (i.scheduledAtUTC && Date.parse(i.scheduledAtUTC) < (i.now ?? this.now()) + 60_000) r.errors.push("schedule is in the past");
    return { ok: r.errors.length === 0, errors: r.errors, warnings: r.warnings };
  }
  async uploadMedia(req: UploadRequest): Promise<UploadResult> {
    this.gate(req.auth, "uploadMedia"); this.log("uploadMedia", { sha: req.sha256 });
    if (this.faults.uploadRejected) throw new ProviderError("permanent_media", "media rejected: unsupported codec");
    this.uploads++; return { publicUrl: `https://media.mock/${req.sha256.slice(0, 12)}.mp4` };
  }
  async scheduleOrPublish(req: PublishRequest): Promise<PublishResult> {
    if (!this.opts.liveWrites) { this.log("scheduleOrPublish:dry"); return { dryRun: true, requestPreview: { idempotencyKey: req.idempotencyKey, platform: req.platform, accountId: req.accountId } }; }
    this.gate(req.auth, "scheduleOrPublish"); this.log("scheduleOrPublish", { key: req.idempotencyKey, platform: req.platform });
    if (this.faults.quotaExhausted) throw new ProviderError("quota", "plan quota exhausted / payment required", { httpStatus: 402 });
    if (this.faults.failPlatforms?.includes(req.platform)) throw new ProviderError("permanent", `platform ${req.platform} rejected the post`, { httpStatus: 422 });
    if ((this.faults.rateLimit ?? 0) > 0) { this.faults.rateLimit!--; throw new ProviderError("rate_limited", "rate limited", { httpStatus: 429, retryAfterMs: 10 }); }
    if ((this.faults.transient ?? 0) > 0) { this.faults.transient!--; throw new ProviderError("transient", "503", { httpStatus: 503 }); }
    if ((this.faults.timeoutBeforeAccept ?? 0) > 0) { this.faults.timeoutBeforeAccept!--; throw new ProviderError("ambiguous", "timeout (request may not have been received)"); }
    if (this.opts.supportsIdempotencyKey !== false) { const ex = [...this.remotes.values()].find(r => r.idempotencyKey === req.idempotencyKey); if (ex) return { dryRun: false, remotePostId: ex.id, state: ex.state, url: ex.url }; }
    const id = `mock_${++this.seq}`;
    const r: MockRemote = { id, idempotencyKey: req.idempotencyKey, accountId: req.accountId, platform: req.platform, metadata: JSON.parse(JSON.stringify(req.metadata)), mediaUrl: req.mediaUrl, scheduledAtUTC: req.scheduledAtUTC, state: req.metadata.visibility === "draft" && req.platform === "tiktok" ? "draft_delivered" : req.scheduledAtUTC ? "scheduled" : "processing", createdAt: this.now() };
    this.remotes.set(id, r);
    if ((this.faults.timeoutAfterAccept ?? 0) > 0) { this.faults.timeoutAfterAccept!--; throw new ProviderError("ambiguous", "timeout after request was sent; outcome unknown"); }
    return { dryRun: false, remotePostId: id, state: r.state };
  }
  /** test helper: advance remote lifecycle. */
  setRemote(id: string, state: RemoteState, extra: { url?: string; error?: string } = {}) { const r = this.remotes.get(id); if (!r) throw new Error("no remote " + id); r.state = state; if (extra.url) r.url = extra.url; if (extra.error) r.error = extra.error; }
  tick(nowMs: number) { for (const r of this.remotes.values()) if (r.state === "scheduled" && r.scheduledAtUTC && Date.parse(r.scheduledAtUTC) <= nowMs) { r.state = "published"; r.url = `https://mock.example/${r.platform}/${r.id}`; } }
  async getStatus(id: string): Promise<RemoteStatus> {
    this.log("getStatus", id); if (this.faults.tokenExpired) throw new ProviderError("auth", "token expired", { httpStatus: 401 });
    const r = this.remotes.get(id); if (!r) throw new ProviderError("not_found", "post not found", { httpStatus: 404 });
    return { remotePostId: r.id, state: r.state, url: r.url, error: r.error, scheduledAtUTC: r.scheduledAtUTC ?? undefined };
  }
  async cancel(id: string, auth: WriteAuth) {
    if (!this.opts.liveWrites) throw new ProviderError("blocked_dry_run", "cancel: dry-run");
    this.gate(auth, "cancel"); this.log("cancel", id);
    if (this.faults.cancelFails) throw new ProviderError("transient", "cancel failed: provider error", { httpStatus: 500 });
    const r = this.remotes.get(id); if (!r) return { cancelled: true };
    if (r.state === "published") throw new ProviderError("permanent", "published posts cannot be deleted");
    r.state = "cancelled"; return { cancelled: true };
  }
  async reconcile(q: ReconcileQuery): Promise<RemoteStatus | null> {
    this.log("reconcile", q.idempotencyKey);
    const r = [...this.remotes.values()].find(x => x.accountId === q.accountId && x.platform === q.platform && x.metadata.caption.trim() === q.caption.trim() && (x.scheduledAtUTC ?? null) === (q.scheduledAtUTC ?? null));
    return r ? { remotePostId: r.id, state: r.state, url: r.url } : null;
  }
  async retry(id: string, auth: WriteAuth): Promise<RemoteStatus> { this.gate(auth, "retry"); const r = this.remotes.get(id); if (!r) throw new ProviderError("not_found", "no post"); r.state = "scheduled"; r.error = undefined; return { remotePostId: id, state: r.state }; }
}
