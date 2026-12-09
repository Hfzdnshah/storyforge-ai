// Provider-neutral publishing contract. Zernio is the first implementation; direct adapters may follow.
import crypto from "node:crypto";

export const PLATFORMS = ["tiktok", "instagram", "youtube"] as const;
export type Platform = (typeof PLATFORMS)[number];
export type Visibility = "public" | "unlisted" | "private" | "draft" | "friends" | "followers";

export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as any).sort().filter(k => (v as any)[k] !== undefined).map(k => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
export const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export const hashOf = (v: unknown) => sha256(stable(v));

export interface Disclosure { aiGenerated: boolean; paidPromotion: boolean; brandedContent?: boolean }
export interface PostMetadata {
  kind: "post_metadata"; platform: Platform; language: string;
  title?: string; caption: string; description?: string; hashtags: string[];
  visibility: Visibility; disclosure: Disclosure;
  interactions: { comment: boolean; duet: boolean; stitch: boolean };
  madeForKids?: boolean; categoryId?: string; shareToFeed?: boolean;
  /** media provenance recorded for rights review */
  rights?: { origin: string; license: string; musicLicensed: boolean };
}
export interface MediaDescriptor { sha256: string; sizeBytes: number; mime: string; width?: number; height?: number; durationMs?: number; origin?: string; license?: string }

export interface AccountInfo {
  id: string; platform: string; username: string; displayName?: string; active: boolean;
  canPost: boolean; needsReconnect: boolean; issues: string[]; lastCheckedAt: string;
  permissions?: string[]; quota?: { remaining?: number; note?: string };
}
export interface PlatformCaps { platform: Platform; maxCaption: number; maxTitle?: number; minDurationMs: number; maxDurationMs: number; maxBytes: number; aspect: "9:16"; maxHashtags: number; scheduling: boolean; requiresProfessionalAccount?: boolean; autoPublishAllowed: boolean; notes: string[] }
export interface ProviderCapabilities {
  provider: string; platforms: PlatformCaps[]; supportsSchedule: boolean; supportsCancel: boolean; supportsReschedule: boolean;
  supportsIdempotencyKey: boolean; supportsRetry: boolean; supportsList: boolean; quotaVisible: boolean;
}
export interface ValidationResult { ok: boolean; errors: string[]; warnings: string[] }

export type RemoteState = "draft" | "scheduled" | "uploading" | "processing" | "published" | "failed" | "cancelled" | "draft_delivered" | "pending_approval";
export interface RemoteStatus { remotePostId: string; state: RemoteState; url?: string; error?: string; errorCategory?: string; scheduledAtUTC?: string; raw?: unknown }

export type ProviderErrorKind = "transient" | "rate_limited" | "auth" | "permanent_media" | "permanent" | "quota" | "ambiguous" | "not_found" | "blocked_dry_run" | "unauthorized_write";
export class ProviderError extends Error {
  constructor(public kind: ProviderErrorKind, message: string, public opts: { httpStatus?: number; retryAfterMs?: number; code?: string } = {}) { super(message); this.name = "ProviderError"; }
  get retryable() { return this.kind === "transient" || this.kind === "rate_limited"; }
}

/** Proof that the owner consented. Verified by the adapter AND the service; never created by graph nodes. */
export interface Consent {
  id: string; actor: string; scope: string; account: string; platform: string; exportHash: string; metadataHash: string;
  visibility: string; schedule: string | null; createdAt: number; expiresAt: number; revokedAt: number | null; kind?: "post" | "rule"; ruleId?: string | null;
}
export interface WriteAuth { consent: Consent; exportHash: string; metadataHash: string; account: string; platform: string; visibility: string; schedule: string | null; now?: number }

export interface UploadRequest { filePath: string; filename: string; mime: string; sha256: string; auth: WriteAuth }
export interface UploadResult { publicUrl: string; dryRun?: boolean }
export interface PublishRequest { idempotencyKey: string; accountId: string; platform: Platform; mediaUrl: string; metadata: PostMetadata; scheduledAtUTC: string | null; timezone: string; auth: WriteAuth }
export interface PublishResult { dryRun: boolean; remotePostId?: string; state?: RemoteState; url?: string; requestPreview?: unknown; raw?: unknown }
export interface ReconcileQuery { idempotencyKey: string; accountId: string; platform: Platform; scheduledAtUTC: string | null; caption: string }

export interface PublishingProvider {
  readonly name: string;
  listAccounts(): Promise<AccountInfo[]>;
  capabilities(): ProviderCapabilities;
  validate(input: { platform: Platform; accountId: string; media: MediaDescriptor; metadata: PostMetadata; scheduledAtUTC: string | null; now?: number }): Promise<ValidationResult>;
  uploadMedia(req: UploadRequest): Promise<UploadResult>;
  scheduleOrPublish(req: PublishRequest): Promise<PublishResult>;
  getStatus(remotePostId: string): Promise<RemoteStatus>;
  cancel(remotePostId: string, auth: WriteAuth): Promise<{ cancelled: boolean; dryRun?: boolean }>;
  reconcile(q: ReconcileQuery): Promise<RemoteStatus | null>;
  retry?(remotePostId: string, auth: WriteAuth): Promise<RemoteStatus>;
}

/** Shared consent check: binding to exact exportHash+metadataHash+account+platform+visibility+schedule, expiry, revocation. */
export function consentProblem(a: WriteAuth, nowMs = Date.now()): string | null {
  const c = a.consent; if (!c) return "no consent";
  const now = a.now ?? nowMs;
  if (/^(node|graph|workflow|system):/.test(c.actor)) return `consent actor '${c.actor}' is not an owner/rule authorization`;
  if (c.revokedAt) return "consent revoked";
  if (c.expiresAt <= now) return "consent expired";
  if (c.exportHash !== a.exportHash) return "consent bound to a different export hash";
  if (c.metadataHash !== a.metadataHash) return "consent bound to different metadata";
  if (c.account !== a.account) return "consent bound to a different account";
  if (c.platform !== a.platform) return "consent bound to a different platform";
  if (c.visibility !== a.visibility) return "consent bound to a different visibility";
  if ((c.schedule ?? null) !== (a.schedule ?? null)) return "consent bound to a different schedule";
  return null;
}

/** Redact any secret value (and Bearer tokens) from text before logging or returning it. */
export function redact(s: string, secrets: Array<string | undefined> = []): string {
  let out = String(s).replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]").replace(/(sk|zk|key|token)[_-][A-Za-z0-9]{12,}/gi, "[redacted]");
  for (const x of [...secrets, process.env.ZERNIO_API_KEY]) if (x && x.length >= 6) out = out.split(x).join("[redacted]");
  return out;
}
export const maskId = (id: string) => (id.length > 4 ? `…${id.slice(-4)}` : id);
