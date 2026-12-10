// Shared base for the Zernio v2 adapter (zernio2.ts): HTTP with bounded retries, write gating, capabilities, validation, post status mapping, cancel. Token ONLY from env ZERNIO_API_KEY. Default DRY-RUN: any external write needs liveWrites===true AND a valid consent.
// Zernio API v1 is no longer called anywhere (v1 support ends 2027-03-07). Base URL: https://api.zernio.com/v2.
import { ProviderError, consentProblem, redact, PLATFORMS, type AccountInfo, type MediaDescriptor, type Platform, type PostMetadata, type ProviderCapabilities, type PublishRequest, type PublishResult, type PublishingProvider, type ReconcileQuery, type RemoteState, type RemoteStatus, type UploadRequest, type UploadResult, type ValidationResult, type WriteAuth } from "./provider.js";
import { PLATFORM_RULES, validateAgainstRules } from "./metadata.js";

export interface ZernioConfig {
  baseUrl?: string; liveWrites?: boolean; env?: Record<string, string | undefined>; fetchImpl?: typeof fetch;
  maxRetries?: number; maxRetryAfterMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number;
}
export type Http = { status: number; headers: Headers; body: any };

export const ZERNIO_V2_BASE = "https://api.zernio.com/v2";

export abstract class ZernioProvider implements PublishingProvider {
  readonly name = "zernio";
  protected base: string; protected live: boolean; protected env: Record<string, string | undefined>; protected f: typeof fetch; protected maxRetries: number; protected maxRetryAfter: number; protected timeout: number; protected sleep: (ms: number) => Promise<void>;
  constructor(protected cfg: ZernioConfig = {}) {
    this.env = cfg.env ?? process.env;
    this.base = (cfg.baseUrl ?? this.env.ZERNIO_BASE_URL ?? ZERNIO_V2_BASE).replace(/\/+$/, "");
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
  /** Maps an error response to a ProviderError (v2 typed error envelope, see zernio2.ts). */
  protected abstract fail(h: Http, what: string): never;
  abstract listAccounts(): Promise<AccountInfo[]>;
  abstract uploadMedia(req: UploadRequest): Promise<UploadResult>;
  abstract scheduleOrPublish(req: PublishRequest): Promise<PublishResult>;
  abstract retry(id: string, auth: WriteAuth): Promise<RemoteStatus>;
  abstract getStatus(id: string): Promise<RemoteStatus>;
  abstract reconcile(q: ReconcileQuery): Promise<RemoteStatus | null>;
  abstract buildPostBody(r: Pick<PublishRequest, "accountId" | "platform" | "mediaUrl" | "metadata" | "scheduledAtUTC" | "timezone">): any;
  capabilities(): ProviderCapabilities {
    return { provider: "zernio", platforms: PLATFORMS.map(p => PLATFORM_RULES[p]), supportsSchedule: true, supportsCancel: true, supportsReschedule: false, supportsIdempotencyKey: true, supportsRetry: true, supportsList: true, quotaVisible: false };
  }
  async validate(i: { platform: Platform; accountId: string; media: MediaDescriptor; metadata: PostMetadata; scheduledAtUTC: string | null; now?: number }): Promise<ValidationResult> {
    const r = validateAgainstRules(i.platform, i.media, i.metadata);
    if (i.scheduledAtUTC && Date.parse(i.scheduledAtUTC) < (i.now ?? this.cfg.now?.() ?? Date.now()) + 60_000) r.errors.push("schedule is in the past (provider would publish immediately)");
    return { ok: r.errors.length === 0, errors: r.errors, warnings: r.warnings };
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
    return { remotePostId: post.id, state, url: e?.platformPostUrl || undefined, error: e?.errorMessage ? this.scrub(e.errorMessage) : undefined, errorCategory: e?.errorCategory, scheduledAtUTC: post.scheduledFor ? new Date(post.scheduledFor).toISOString() : undefined, raw: undefined };
  }
  async cancel(id: string, auth: WriteAuth) {
    this.requireWrite(auth, "cancel");
    const h = await this.http("DELETE", `/posts/${encodeURIComponent(id)}`, { idempotent: true });
    if (h.status === 404) return { cancelled: true }; if (h.status >= 400) this.fail(h, "cancel (published posts cannot be deleted; use unpublish)");
    return { cancelled: true };
  }
}
