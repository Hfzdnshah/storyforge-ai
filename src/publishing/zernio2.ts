// Zernio API v2 adapter (https://api.zernio.com/v2). Same safety model as v1: dry-run by default, writes need liveWrites + valid consent, token only from env ZERNIO_API_KEY.
// v2 facts verified from docs.zernio.com (2026-12-09): ids are `id`, lists are {data, pagination:{nextCursor}}, errors are {error:{code,type,message,retryable,requestId}},
// POST /posts takes Idempotency-Key and answers 201 (scheduled) or 202 (due now; publish job = job_post_{id} polled at GET /jobs/{jobId}), duplicate content = 409 duplicate_content (+details.existingPostId),
// media = POST /media/uploads -> PUT uploadUrl -> complete (404 until the file reached storage). Live-verified 2026-12-09: complete = POST /media/uploads/{id}/complete (needs Idempotency-Key, as does create). NOT verifiable from docs: isDraft for non-TikTok, account-health route; see docs/spec/PUBLISHING.md.
import fs from "node:fs";
import { ProviderError, PLATFORMS, type AccountInfo, type PublishRequest, type PublishResult, type RemoteStatus, type ReconcileQuery, type UploadRequest, type UploadResult, type WriteAuth } from "./provider.js";
import { ZernioProvider, type Http, type ZernioConfig } from "./zernio.js";

export const ZERNIO_V2_BASE = "https://api.zernio.com/v2";
const BAD_STATUS = /^(error|disconnected|expired|inactive|revoked|invalid|reauth|needs_reconnect)/i;
const QUOTA = /quota|usage_billing|payment|billing|plan_limit|upgrade|insufficient/i;

export class ZernioV2Provider extends ZernioProvider {
  readonly apiVersion = "v2";
  private jobPollMs: number; private jobMaxPolls: number;
  constructor(cfg: ZernioConfig & { jobPollMs?: number; jobMaxPolls?: number } = {}) {
    const env = cfg.env ?? process.env;
    super({ ...cfg, baseUrl: cfg.baseUrl ?? env.ZERNIO_BASE_URL ?? ZERNIO_V2_BASE });
    this.jobPollMs = cfg.jobPollMs ?? 2000; this.jobMaxPolls = cfg.jobMaxPolls ?? 30;
  }
  /** v2 typed error envelope: branch on error.code / error.type, never on message. */
  protected override fail(h: Http, what: string): never {
    const e = typeof h.body?.error === "object" && h.body.error ? h.body.error : { message: h.body?.error ?? h.body?.message };
    const code: string | undefined = e.code; const type: string | undefined = e.type; const msg = this.scrub(String(e.message ?? `HTTP ${h.status}`)) + (e.requestId ? ` (request ${e.requestId})` : "");
    const o = { httpStatus: h.status, code };
    if (h.status === 401 || h.status === 403 || type === "authentication_error" || type === "permission_error") throw new ProviderError("auth", `${what}: ${msg} (needs reconnect/new credentials)`, o);
    if (h.status === 402 || QUOTA.test(`${code}`)) throw new ProviderError("quota", `${what}: blocked by plan/billing: ${msg}`, o);
    if (h.status === 404 || type === "not_found") throw new ProviderError("not_found", `${what}: not found`, o);
    if (h.status === 429 || type === "rate_limit_error") throw new ProviderError("rate_limited", `${what}: ${msg}`, o);
    if (e.retryable === true) throw new ProviderError("transient", `${what}: ${msg}`, o);
    if (/media|video|codec|aspect|duration|file_size/i.test(`${code} ${e.param ?? ""}`)) throw new ProviderError("permanent_media", `${what}: media rejected: ${msg}`, o);
    throw new ProviderError("permanent", `${what}: ${msg}${e.param ? ` [${e.param}]` : ""}`, o);
  }
  private data(b: any) { return b?.data ?? b?.post ?? b; }

  override async listAccounts(): Promise<AccountInfo[]> {
    const out: any[] = []; let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const a = await this.http("GET", `/accounts?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { idempotent: true }); if (a.status >= 400) this.fail(a, "accounts");
      out.push(...(a.body?.data ?? [])); cursor = a.body?.pagination?.nextCursor ?? undefined; if (!cursor) break;
    }
    const now = new Date(this.cfg.now?.() ?? Date.now()).toISOString();
    return out.filter(x => (PLATFORMS as readonly string[]).includes(x.platform)).map((x: any): AccountInfo => {
      // v2 per-account fields are undocumented: isActive/displayName are optional, health derives from status/canPost/needsReconnect (documented v1 health fields).
      const badStatus = typeof x.status === "string" && BAD_STATUS.test(x.status);
      const needsReconnect = x.needsReconnect === true || x.isActive === false || badStatus;
      const active = !needsReconnect;
      return { id: x.id, platform: x.platform, username: x.username ?? "", displayName: x.displayName, active, canPost: x.canPost !== false && active, needsReconnect, issues: (x.issues ?? []).map((s: string) => this.scrub(String(s))), lastCheckedAt: now };
    });
  }

  override async uploadMedia(req: UploadRequest): Promise<UploadResult> {
    this.requireWrite(req.auth, "uploadMedia");
    const idem = `upload-${req.sha256}`; // live-verified: v2 rejects POST /media/uploads without Idempotency-Key; hash-derived so retries reuse the same upload
    const c = await this.http("POST", "/media/uploads", { body: { filename: req.filename, contentType: req.mime }, headers: { "Idempotency-Key": idem }, idempotent: true }); if (c.status >= 400) this.fail(c, "media upload");
    const u = this.data(c.body); if (!u?.uploadUrl || !u?.id) throw new ProviderError("permanent", "media upload response missing id/uploadUrl");
    const put = await this.http("PUT", u.uploadUrl, { rawBody: fs.readFileSync(req.filePath), headers: { "Content-Type": req.mime }, idempotent: true, absolute: true, noAuth: true }); // never send the API key to the storage host
    if (put.status >= 400) throw new ProviderError(put.status === 403 ? "transient" : "permanent_media", `media PUT failed with HTTP ${put.status}`, { httpStatus: put.status });
    for (let i = 0; i < 5; i++) { // 404 = file not in storage yet
      const d = await this.http("POST", `/media/uploads/${encodeURIComponent(u.id)}/complete`, { headers: { "Idempotency-Key": `${idem}-complete` }, idempotent: true });
      if (d.status === 404 && d.body?.error?.code !== "endpoint_not_found" && i < 4) { await this.sleep(500 * 2 ** i); continue; }
      if (d.status >= 400) this.fail(d, "media upload completion");
      const url = this.data(d.body)?.url ?? u.url; if (!url) throw new ProviderError("permanent", "media completion returned no url"); return { publicUrl: url };
    }
    throw new ProviderError("transient", "media upload not visible in storage after retries");
  }

  /** v2 body, live-validated against POST /v2/posts/validations (2026-12-09): platform settings live in platforms[].platformOptions (camelCase), no tiktokSettings/platformSpecificData,
   *  scheduledFor is an absolute UTC instant, isDraft is top-level. Draft: TikTok = platformOptions.draft + publishNow; YouTube = private upload; Instagram refused (delivery semantics unverified). */
  override buildPostBody(r: Pick<PublishRequest, "accountId" | "platform" | "mediaUrl" | "metadata" | "scheduledAtUTC" | "timezone">) {
    const m = r.metadata; const draft = m.visibility === "draft"; const o: any = {};
    if (draft && r.platform === "instagram") throw new ProviderError("permanent", "draft is not verified for instagram on Zernio v2; choose scheduled/private instead");
    if (r.platform === "tiktok") {
      const priv = m.visibility === "public" ? "PUBLIC_TO_EVERYONE" : m.visibility === "friends" ? "MUTUAL_FOLLOW_FRIENDS" : m.visibility === "followers" ? "FOLLOWER_OF_CREATOR" : "SELF_ONLY";
      Object.assign(o, { privacyLevel: priv, allowComment: m.interactions.comment, allowDuet: m.interactions.duet, allowStitch: m.interactions.stitch, contentPreviewConfirmed: true, expressConsentGiven: true, ...(draft ? { draft: true } : {}), videoMadeWithAi: m.disclosure.aiGenerated === true, ...(m.disclosure.paidPromotion ? { commercialContentType: "brand_content" } : {}) });
    } else if (r.platform === "youtube") {
      Object.assign(o, { title: m.title, visibility: m.visibility === "unlisted" ? "unlisted" : m.visibility === "public" ? "public" : "private", madeForKids: m.madeForKids ?? false, containsSyntheticMedia: m.disclosure.aiGenerated, ...(m.categoryId ? { categoryId: m.categoryId } : {}) });
    } else if (r.platform === "instagram") Object.assign(o, { shareToFeed: m.shareToFeed ?? true });
    const b: any = { content: r.platform === "youtube" ? (m.description ?? m.caption) : m.caption, mediaItems: [{ type: "video", url: r.mediaUrl }], platforms: [{ platform: r.platform, accountId: r.accountId, platformOptions: o }] };
    if (draft) { if (r.platform === "tiktok") b.publishNow = true; } // live-verified: TikTok draft = platformOptions.draft (top-level isDraft is Zernio's own, not a TikTok-app draft); publishNow sends it to the TikTok app now. SELF_ONLY stays so an ignored flag is rejected, never published
    else if (r.scheduledAtUTC) b.scheduledFor = new Date(r.scheduledAtUTC).toISOString(); else b.publishNow = true;
    return b;
  }
  private async waitJob(id: string): Promise<{ status: string; error?: string } | null> {
    for (let i = 0; i < this.jobMaxPolls; i++) {
      const j = await this.http("GET", `/jobs/${encodeURIComponent(`job_post_${id}`)}`, { idempotent: true });
      if (j.status === 404) return null; if (j.status >= 400) return null;
      const s = this.data(j.body)?.status; if (s === "succeeded" || s === "failed") return { status: s, error: this.data(j.body)?.error?.message };
      await this.sleep(this.jobPollMs);
    }
    return null;
  }
  override async scheduleOrPublish(req: PublishRequest): Promise<PublishResult> {
    const body = this.buildPostBody(req);
    if (!this.live) return { dryRun: true, requestPreview: { method: "POST", path: "/posts", idempotencyKey: req.idempotencyKey, body } };
    this.requireWrite(req.auth, "scheduleOrPublish");
    const h = await this.http("POST", "/posts", { body, headers: { "Idempotency-Key": req.idempotencyKey }, idempotent: true });
    if (h.status === 409) {
      const e = h.body?.error; const existing = e?.details?.existingPostId;
      if (e?.code === "duplicate_content" || existing) {
        if (existing) { const st = await this.getStatus(existing); return { dryRun: false, remotePostId: st.remotePostId, state: st.state, url: st.url, raw: { status: 409, duplicate: true } }; }
        const found = await this.reconcile({ idempotencyKey: req.idempotencyKey, accountId: req.accountId, platform: req.platform, scheduledAtUTC: req.scheduledAtUTC, caption: req.metadata.caption });
        if (found) return { dryRun: false, remotePostId: found.remotePostId, state: found.state, url: found.url, raw: found.raw };
      }
      throw new ProviderError("ambiguous", "409 conflict but existing post not found; reconcile manually", { httpStatus: 409, code: e?.code });
    }
    if (h.status >= 400) this.fail(h, "create post");
    const post = this.data(h.body); const id = post?.id; if (!id) throw new ProviderError("ambiguous", "create succeeded without a post id; reconcile");
    let st = this.mapPost(post);
    if (h.status === 202) { // due-now: wait (bounded) for the publish job, then read the post
      const job = await this.waitJob(id);
      if (job?.status === "failed") st = { ...st, state: "failed", error: job.error ? this.scrub(job.error) : st.error };
      else { try { st = await this.getStatus(id); } catch { /* keep initial */ } }
    }
    return { dryRun: false, remotePostId: id, state: st.state, url: st.url, raw: { status: h.status } };
  }
  override async getStatus(id: string): Promise<RemoteStatus> {
    const h = await this.http("GET", `/posts/${encodeURIComponent(id)}`, { idempotent: true }); if (h.status >= 400) this.fail(h, "get post");
    return this.mapPost(this.data(h.body));
  }
  override async retry(id: string, auth: WriteAuth): Promise<RemoteStatus> {
    this.requireWrite(auth, "retry");
    const h = await this.http("POST", `/posts/${encodeURIComponent(id)}/retries`, { idempotent: false }); if (h.status >= 400) this.fail(h, "retry");
    await this.waitJob(id); return this.getStatus(id);
  }
  override async reconcile(q: ReconcileQuery): Promise<RemoteStatus | null> {
    const wantAt = q.scheduledAtUTC ? Date.parse(q.scheduledAtUTC) : null; let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const h = await this.http("GET", `/posts?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { idempotent: true }); if (h.status >= 400) this.fail(h, "list posts");
      for (const p of h.body?.data ?? []) {
        const e = (p.platforms ?? []).find((x: any) => (x.accountId?.id ?? x.accountId?._id ?? x.accountId) === q.accountId && x.platform === q.platform); if (!e) continue;
        const sameAt = wantAt === null || (p.scheduledFor && Math.abs(Date.parse(p.scheduledFor) - wantAt) < 60_000);
        if (sameAt && typeof p.content === "string" && p.content.trim() === q.caption.trim()) return this.mapPost(p);
      }
      cursor = h.body?.pagination?.nextCursor ?? undefined; if (!cursor) break;
    }
    return null;
  }
}

/** Factory: v2 is the default; ZERNIO_API_VERSION=v1 (or apiVersion:"v1") keeps the deprecated v1 adapter (support ends 2027-03-07). */
export function createZernioProvider(cfg: ZernioConfig & { apiVersion?: "v1" | "v2" } = {}): ZernioProvider {
  const env = cfg.env ?? process.env; const v = cfg.apiVersion ?? (env.ZERNIO_API_VERSION === "v1" ? "v1" : "v2");
  return v === "v1" ? new ZernioProvider(cfg) : new ZernioV2Provider(cfg);
}
