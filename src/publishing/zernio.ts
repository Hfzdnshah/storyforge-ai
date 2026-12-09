// Real Zernio HTTP adapter. Token ONLY from env ZERNIO_API_KEY. Default DRY-RUN: any external write needs liveWrites===true AND a valid consent.
// Paths verified from docs.zernio.com via MCP docs_search (2026-12-09): base https://zernio.com/api/v1 (v1 deprecated, support ends 2027-03-07; v2 = https://api.zernio.com/v2).
import fs from "node:fs";
import { ProviderError, consentProblem, redact, PLATFORMS, type AccountInfo, type MediaDescriptor, type Platform, type PostMetadata, type ProviderCapabilities, type PublishRequest, type PublishResult, type PublishingProvider, type ReconcileQuery, type RemoteState, type RemoteStatus, type UploadRequest, type UploadResult, type ValidationResult, type WriteAuth } from "./provider.js";
import { PLATFORM_RULES, validateAgainstRules } from "./metadata.js";
import { utcToLocal } from "./time.js";

export interface ZernioConfig {
  baseUrl?: string; liveWrites?: boolean; env?: Record<string, string | undefined>; fetchImpl?: typeof fetch;
  maxRetries?: number; maxRetryAfterMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number;
}
export type Http = { status: number; headers: Headers; body: any };

export class ZernioProvider implements PublishingProvider {
  readonly name = "zernio";
  protected base: string; protected live: boolean; protected env: Record<string, string | undefined>; protected f: typeof fetch; protected maxRetries: number; protected maxRetryAfter: number; protected timeout: number; protected sleep: (ms: number) => Promise<void>;
  constructor(protected cfg: ZernioConfig = {}) {
    this.env = cfg.env ?? process.env;
    this.base = (cfg.baseUrl ?? this.env.ZERNIO_BASE_URL ?? "https://zernio.com/api/v1").replace(/\/+$/, "");
    this.live = cfg.liveWrites === true; this.f = cfg.fetchImpl ?? fetch; this.maxRetries = cfg.maxRetries ?? 3; this.maxRetryAfter = cfg.maxRetryAfterMs ?? 60_000; this.timeout = cfg.timeoutMs ?? 30_000;
    this.sleep = cfg.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  }
  get tokenConfigured() { return Boolean(this.env.ZERNIO_API_KEY); }
  protected token(): string { const t = this.env.ZERNIO_API_KEY; if (!t) throw new ProviderError("auth", "ZERNIO_API_KEY is not set in the environment", { code: "no_token" }); return t; }
  protected scrub(s: string) { return redact(s, [this.env.ZERNIO_API_KEY]); }

  protected requireWrite(auth: WriteAuth | undefined, what: string) {
    if (!this.live) throw new ProviderError("blocked_dry_run", `${what}: dry-run (liveWrites is not true)`);
    if (!auth) throw new ProviderError("unauthorized_write", `${what}: consent required`);
    const p = consentProblem(auth); if (p) throw new ProviderError("unauthorized_write", `${what}: ${p}`);
  }

  /** Single bounded-retry HTTP call. attempts: 429 -> Retry-After; 5xx -> retried only if `idempotent`; network error -> retried only if idempotent else ambiguous. */
  protected async http(method: string, path: string, o: { body?: unknown; headers?: Record<string, string>; idempotent: boolean; absolute?: boolean; rawBody?: Buffer; noAuth?: boolean }): Promise<Http> {
    const url = o.absolute ? path : this.base + path; let attempt = 0;
    for (;;) {
      attempt++;
      const headers: Record<string, string> = { ...(o.headers ?? {}) };
      if (!o.noAuth) headers.Authorization = `Bearer ${this.token()}`;
      let body: any; if (o.rawBody) body = o.rawBody; else if (o.body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(o.body); }
      let res: Response;
      try { res = await this.f(url, { method, headers, body, signal: AbortSignal.timeout(this.timeout) }); }
      catch (e: any) {
        const msg = this.scrub(String(e?.cause?.code ?? e?.message ?? e));
        if (o.idempotent && attempt <= this.maxRetries) { await this.sleep(Math.min(250 * 2 ** (attempt - 1), 5000)); continue; }
        if (method === "GET" || method === "HEAD") throw new ProviderError("transient", `network error: ${msg}`);
        throw new ProviderError("ambiguous", `request outcome unknown (${msg}); must reconcile before any resend`);
      }
      const text = await res.text(); let json: any = undefined; try { json = text ? JSON.parse(text) : undefined; } catch { json = { raw: text.slice(0, 500) }; }
      if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after")); const wait = Number.isFinite(ra) && ra > 0 ? ra * 1000 : 1000 * 2 ** (attempt - 1);
        if (attempt <= this.maxRetries && wait <= this.maxRetryAfter) { await this.sleep(wait); continue; }
        throw new ProviderError("rate_limited", `rate limited${Number.isFinite(ra) ? `, retry after ${ra}s` : ""}`, { httpStatus: 429, retryAfterMs: Math.min(wait, this.maxRetryAfter) });
      }
      if (res.status >= 500) {
        if (o.idempotent && attempt <= this.maxRetries) { await this.sleep(Math.min(500 * 2 ** (attempt - 1), 8000)); continue; }
        throw new ProviderError(o.idempotent || method === "GET" ? "transient" : "ambiguous", `server error ${res.status}${o.idempotent ? "" : "; outcome unknown, reconcile"}`, { httpStatus: res.status });
      }
      return { status: res.status, headers: res.headers, body: json };
    }
  }
  protected fail(h: Http, what: string): never {
    const code = h.body?.code ?? h.body?.error?.code; const msg = this.scrub(String(h.body?.message ?? h.body?.error?.message ?? h.body?.error ?? `HTTP ${h.status}`));
    if (h.status === 401 || h.status === 403) throw new ProviderError("auth", `${what}: ${msg} (needs reconnect/new credentials)`, { httpStatus: h.status, code });
    if (h.status === 402 || /quota|usage_billing|payment_required|payment_method|insufficient_funds|upgrade/i.test(`${code} ${msg}`)) throw new ProviderError("quota", `${what}: blocked by plan/billing: ${msg}`, { httpStatus: h.status, code });
    if (h.status === 404) throw new ProviderError("not_found", `${what}: not found`, { httpStatus: 404, code });
    if (/MEDIA_|media|undecodable|unsupported.*(format|codec)/i.test(`${code} ${msg}`)) throw new ProviderError("permanent_media", `${what}: media rejected: ${msg}`, { httpStatus: h.status, code });
    throw new ProviderError("permanent", `${what}: ${msg}`, { httpStatus: h.status, code });
  }

  async listAccounts(): Promise<AccountInfo[]> {
    const a = await this.http("GET", "/accounts", { idempotent: true }); if (a.status >= 400) this.fail(a, "accounts");
    let health: Http | null = null; try { health = await this.http("GET", "/accounts/health", { idempotent: true }); } catch { health = null; }
    const hm = new Map<string, any>(); for (const x of health?.body?.accounts ?? []) hm.set(x.accountId, x);
    const now = new Date(this.cfg.now?.() ?? Date.now()).toISOString();
    return (a.body?.accounts ?? []).map((x: any): AccountInfo => { const h = hm.get(x._id);
      return { id: x._id, platform: x.platform, username: x.username ?? "", displayName: x.displayName, active: x.isActive !== false, canPost: h ? h.canPost !== false : x.isActive !== false, needsReconnect: Boolean(h?.needsReconnect) || x.isActive === false, issues: (h?.issues ?? []).map((s: string) => this.scrub(s)), lastCheckedAt: now, quota: undefined }; });
  }
  capabilities(): ProviderCapabilities {
    return { provider: "zernio", platforms: PLATFORMS.map(p => PLATFORM_RULES[p]), supportsSchedule: true, supportsCancel: true, supportsReschedule: false, supportsIdempotencyKey: true, supportsRetry: true, supportsList: true, quotaVisible: false };
  }
  async validate(i: { platform: Platform; accountId: string; media: MediaDescriptor; metadata: PostMetadata; scheduledAtUTC: string | null; now?: number }): Promise<ValidationResult> {
    const r = validateAgainstRules(i.platform, i.media, i.metadata);
    if (i.scheduledAtUTC && Date.parse(i.scheduledAtUTC) < (i.now ?? this.cfg.now?.() ?? Date.now()) + 60_000) r.errors.push("schedule is in the past (provider would publish immediately)");
    return { ok: r.errors.length === 0, errors: r.errors, warnings: r.warnings };
  }
  async uploadMedia(req: UploadRequest): Promise<UploadResult> {
    this.requireWrite(req.auth, "uploadMedia");
    const pre = await this.http("POST", "/media/presign", { body: { filename: req.filename, contentType: req.mime }, idempotent: true }); if (pre.status >= 400) this.fail(pre, "media presign");
    const { uploadUrl, publicUrl } = pre.body ?? {}; if (!uploadUrl || !publicUrl) throw new ProviderError("permanent", "presign response missing uploadUrl/publicUrl");
    const buf = fs.readFileSync(req.filePath);
    const put = await this.http("PUT", uploadUrl, { rawBody: buf, headers: { "Content-Type": req.mime }, idempotent: true, absolute: true, noAuth: true }); // never send API key to storage host
    if (put.status >= 400) throw new ProviderError(put.status === 403 ? "transient" : "permanent_media", `media PUT failed with HTTP ${put.status}`, { httpStatus: put.status });
    return { publicUrl };
  }
  /** Maps approved metadata to the POST /v1/posts body. */
  buildPostBody(r: Pick<PublishRequest, "accountId" | "platform" | "mediaUrl" | "metadata" | "scheduledAtUTC" | "timezone">) {
    const m = r.metadata; const draft = m.visibility === "draft";
    const body: any = { content: m.platform === "youtube" ? (m.description ?? m.caption) : m.caption, mediaItems: [{ type: "video", url: r.mediaUrl }], platforms: [{ platform: r.platform, accountId: r.accountId, platformSpecificData: {} }] };
    const psd = body.platforms[0].platformSpecificData;
    if (r.platform === "tiktok") {
      const priv = m.visibility === "public" ? "PUBLIC_TO_EVERYONE" : m.visibility === "friends" ? "MUTUAL_FOLLOW_FRIENDS" : m.visibility === "followers" ? "FOLLOWER_OF_CREATOR" : "SELF_ONLY";
      body.tiktokSettings = { privacy_level: priv, allow_comment: m.interactions.comment, allow_duet: m.interactions.duet, allow_stitch: m.interactions.stitch, content_preview_confirmed: true, express_consent_given: true, ...(draft ? { draft: true } : {}), ...(m.disclosure.paidPromotion ? { commercialContentType: "brand_content" } : {}) };
      // AI disclosure: the TikTok AI-content settings field name could not be verified in docs; disclosure is carried in the caption text.
    } else if (r.platform === "youtube") {
      Object.assign(psd, { title: m.title, visibility: m.visibility === "draft" ? "private" : m.visibility === "unlisted" ? "unlisted" : m.visibility === "public" ? "public" : "private", madeForKids: m.madeForKids ?? false, containsSyntheticMedia: m.disclosure.aiGenerated, ...(m.categoryId ? { categoryId: m.categoryId } : {}) });
    } else if (r.platform === "instagram") { Object.assign(psd, { shareToFeed: m.shareToFeed ?? true }); }
    if (r.platform !== "tiktok" && draft) body.isDraft = true;
    if (!draft) { if (r.scheduledAtUTC) { body.scheduledFor = utcToLocal(r.scheduledAtUTC, r.timezone); body.timezone = r.timezone; } else body.publishNow = true; }
    return body;
  }
  async scheduleOrPublish(req: PublishRequest): Promise<PublishResult> {
    const body = this.buildPostBody(req);
    if (!this.live) return { dryRun: true, requestPreview: { method: "POST", path: "/posts", idempotencyKey: req.idempotencyKey, body } };
    this.requireWrite(req.auth, "scheduleOrPublish");
    const h = await this.http("POST", "/posts", { body, headers: { "Idempotency-Key": req.idempotencyKey }, idempotent: true });
    if (h.status === 409) { const found = await this.reconcile({ idempotencyKey: req.idempotencyKey, accountId: req.accountId, platform: req.platform, scheduledAtUTC: req.scheduledAtUTC, caption: req.metadata.caption }); if (found) return { dryRun: false, remotePostId: found.remotePostId, state: found.state, url: found.url, raw: found.raw }; throw new ProviderError("ambiguous", "409 conflict (duplicate content) but existing post not found; reconcile manually"); }
    if (h.status >= 400) this.fail(h, "create post");
    const post = h.body?.post; if (!post?._id) throw new ProviderError("ambiguous", "create succeeded without a post id; reconcile");
    const st = this.mapPost(post);
    return { dryRun: false, remotePostId: post._id, state: st.state, url: st.url, raw: { status: h.status } };
  }
  protected mapPost(post: any): RemoteStatus {
    const e = post.platforms?.[0]; const es = e?.status; const ps = post.status; let state: RemoteState;
    if (e?.platformSpecificData?.isDraft && es === "published") state = "draft_delivered";
    else if (ps === "pending_approval") state = "pending_approval";
    else if (es === "published" || ps === "published") state = "published";
    else if (es === "failed" || ps === "failed" || ps === "partial") state = "failed";
    else if (ps === "cancelled" || es === "cancelled") state = "cancelled";
    else if (es === "uploading") state = "uploading";
    else if (es === "processing" || ps === "publishing") state = "processing";
    else if (ps === "draft") state = "draft";
    else state = "scheduled";
    return { remotePostId: post.id ?? post._id, state, url: e?.platformPostUrl || undefined, error: e?.errorMessage ? this.scrub(e.errorMessage) : undefined, errorCategory: e?.errorCategory, scheduledAtUTC: post.scheduledFor ? new Date(post.scheduledFor).toISOString() : undefined, raw: undefined };
  }
  async getStatus(id: string): Promise<RemoteStatus> {
    const h = await this.http("GET", `/posts/${encodeURIComponent(id)}`, { idempotent: true }); if (h.status >= 400) this.fail(h, "get post");
    return this.mapPost(h.body?.post ?? h.body);
  }
  async cancel(id: string, auth: WriteAuth) {
    this.requireWrite(auth, "cancel");
    const h = await this.http("DELETE", `/posts/${encodeURIComponent(id)}`, { idempotent: true });
    if (h.status === 404) return { cancelled: true }; if (h.status >= 400) this.fail(h, "cancel (published posts cannot be deleted; use unpublish)");
    return { cancelled: true };
  }
  async retry(id: string, auth: WriteAuth): Promise<RemoteStatus> {
    this.requireWrite(auth, "retry");
    const h = await this.http("POST", `/posts/${encodeURIComponent(id)}/retry`, { idempotent: false }); if (h.status >= 400) this.fail(h, "retry");
    return this.mapPost(h.body?.post);
  }
  /** Find a previously submitted post. NOTE: GET /v1/posts query parameter names were not verifiable from docs here; matching is done client-side on a recent page. */
  async reconcile(q: ReconcileQuery): Promise<RemoteStatus | null> {
    const h = await this.http("GET", `/posts?limit=50`, { idempotent: true }); if (h.status >= 400) this.fail(h, "list posts");
    const wantAt = q.scheduledAtUTC ? Date.parse(q.scheduledAtUTC) : null;
    for (const p of h.body?.posts ?? []) {
      const e = (p.platforms ?? []).find((x: any) => (x.accountId?._id ?? x.accountId) === q.accountId && x.platform === q.platform); if (!e) continue;
      const sameAt = wantAt === null || (p.scheduledFor && Math.abs(Date.parse(p.scheduledFor) - wantAt) < 60_000);
      const sameBody = typeof p.content === "string" && p.content.trim() === q.caption.trim();
      if (sameAt && sameBody) return this.mapPost(p);
    }
    return null;
  }
}
