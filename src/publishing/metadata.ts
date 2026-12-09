// Deterministic per-platform metadata generator. No LLM, no network. Limits come from provider docs (see PLATFORM_RULES notes).
import { PLATFORMS, hashOf, type Platform, type PlatformCaps, type PostMetadata, type Visibility, type MediaDescriptor, type ValidationResult } from "./provider.js";

/** Limits. Verified-by-docs (docs.zernio.com via docs_search 2026-12-09): TikTok caption 2200, 3s-10min, 9:16, 4GB; Instagram caption 2200, Reel 3s-15min, 300MB;
 *  YouTube title 100, Shorts <=3min vertical/square. NOT re-fetched from platform docs: YouTube description 5000 and >15-hashtag ignore rule, IG 30 hashtag cap. */
export const PLATFORM_RULES: Record<Platform, PlatformCaps> = {
  tiktok: { platform: "tiktok", maxCaption: 2200, minDurationMs: 3000, maxDurationMs: 600_000, maxBytes: 4 * 1024 ** 3, aspect: "9:16", maxHashtags: 5, scheduling: true, autoPublishAllowed: false,
    notes: ["TikTok requires per-post content-preview confirmation and express consent; unattended publishing is not allowed, auto mode stops at inbox draft/review.", "Accounts on TikTok Business-app lane publish videos public-only; non-public needs draft delivery.", "Unaudited direct-post clients are limited to private (SELF_ONLY) visibility by TikTok.", "Draft needs <=1080x1920 and fast-start (moov at front)."] },
  instagram: { platform: "instagram", maxCaption: 2200, minDurationMs: 3000, maxDurationMs: 900_000, maxBytes: 300 * 1024 ** 2, aspect: "9:16", maxHashtags: 30, scheduling: true, requiresProfessionalAccount: true, autoPublishAllowed: true,
    notes: ["Requires an Instagram professional (Business/Creator) account; personal accounts are not supported.", "A single video publishes as a Reel."] },
  youtube: { platform: "youtube", maxCaption: 5000, maxTitle: 100, minDurationMs: 1000, maxDurationMs: 180_000, maxBytes: 256 * 1024 ** 3, aspect: "9:16", maxHashtags: 15, scheduling: true, autoPublishAllowed: true,
    notes: ["Shorts classification is platform controlled: vertical/square and <=3 min; there is no guaranteed API flag.", "Set containsSyntheticMedia for realistic synthetic content; set madeForKids explicitly.", "Unverified API projects can be locked to private by YouTube."] },
};

export function sanitizeHashtags(raw: string[], max: number): string[] {
  const seen = new Set<string>(); const out: string[] = [];
  for (const r of raw) {
    const t = String(r).normalize("NFKC").replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, "").slice(0, 60);
    if (!t || /^\d+$/.test(t)) continue; const k = t.toLowerCase(); if (seen.has(k)) continue; seen.add(k); out.push(t); if (out.length >= max) break;
  }
  return out;
}
const DISCLOSURE_LINE: Record<string, string> = { en: "AI-generated content.", ms: "Kandungan dijana AI." };

export interface MetadataInput {
  platform: Platform; title: string; summary: string; language?: string; hashtags?: string[]; series?: string;
  aiGenerated?: boolean; paidPromotion?: boolean; visibility?: Visibility; madeForKids?: boolean; categoryId?: string;
  interactions?: Partial<PostMetadata["interactions"]>; rights?: PostMetadata["rights"];
}
function clip(s: string, n: number) { const a = Array.from(s); return a.length <= n ? s : a.slice(0, Math.max(0, n - 1)).join("").trimEnd() + "…"; }
export function generateMetadata(i: MetadataInput): PostMetadata {
  const rules = PLATFORM_RULES[i.platform]; const lang = i.language ?? "en"; const ai = i.aiGenerated ?? true;
  const tags = sanitizeHashtags([...(i.hashtags ?? []), ...(i.series ? [i.series] : []), ...(i.platform === "youtube" ? ["Shorts"] : [])], rules.maxHashtags);
  const disc = ai ? (DISCLOSURE_LINE[lang] ?? DISCLOSURE_LINE.en) : "";
  const tagLine = tags.map(t => "#" + t).join(" ");
  const summary = i.summary.trim();
  const reserve = [disc, tagLine].filter(Boolean).join("\n\n"); const reserveLen = reserve ? Array.from(reserve).length + 2 : 0;
  const body = clip(summary, Math.max(0, rules.maxCaption - reserveLen));
  const caption = [body, disc, tagLine].filter(Boolean).join("\n\n");
  const md: PostMetadata = { kind: "post_metadata", platform: i.platform, language: lang, caption, hashtags: tags, visibility: i.visibility ?? "private",
    disclosure: { aiGenerated: ai, paidPromotion: i.paidPromotion ?? false, brandedContent: i.paidPromotion ?? false },
    interactions: { comment: i.interactions?.comment ?? true, duet: i.interactions?.duet ?? false, stitch: i.interactions?.stitch ?? false }, rights: i.rights };
  if (i.platform === "youtube") { md.title = clip(i.title.trim(), rules.maxTitle!); md.description = caption; md.madeForKids = i.madeForKids ?? false; md.categoryId = i.categoryId ?? "22"; }
  if (i.platform === "instagram") md.shareToFeed = true;
  return md;
}
export const metadataHash = (m: PostMetadata) => hashOf(m);

/** Local (provider independent) validation against PLATFORM_RULES. */
export function validateAgainstRules(platform: Platform, media: MediaDescriptor, md: PostMetadata): ValidationResult {
  const r = PLATFORM_RULES[platform]; const errors: string[] = []; const warnings: string[] = [];
  if (!PLATFORMS.includes(platform)) errors.push(`unsupported platform ${platform}`);
  if (md.platform !== platform) errors.push(`metadata is for ${md.platform}, not ${platform}`);
  if (Array.from(md.caption).length > r.maxCaption) errors.push(`caption exceeds ${r.maxCaption} chars`);
  if (platform === "youtube") { if (!md.title) errors.push("YouTube title required"); else if (Array.from(md.title).length > r.maxTitle!) errors.push(`title exceeds ${r.maxTitle} chars`); if (md.madeForKids === undefined) errors.push("madeForKids must be set explicitly"); }
  if (md.hashtags.length > r.maxHashtags) errors.push(`more than ${r.maxHashtags} hashtags`);
  if (md.hashtags.some(h => !/^[\p{L}\p{N}_]+$/u.test(h))) errors.push("hashtags contain unsafe characters");
  if (!media.mime.startsWith("video/")) errors.push(`media must be video, got ${media.mime}`);
  if (media.durationMs !== undefined) { if (media.durationMs < r.minDurationMs) errors.push(`video shorter than ${r.minDurationMs / 1000}s`); if (media.durationMs > r.maxDurationMs) errors.push(`video longer than ${r.maxDurationMs / 1000}s for ${platform}`); }
  if (media.sizeBytes > r.maxBytes) errors.push(`file larger than ${r.maxBytes} bytes`);
  if (media.width && media.height) { const ratio = media.width / media.height; if (platform !== "youtube" ? Math.abs(ratio - 9 / 16) > 0.02 : ratio > 1.0) errors.push(`aspect ${media.width}x${media.height} is not vertical 9:16`); if (platform === "tiktok" && (media.width > 1080 || media.height > 1920)) warnings.push("larger than 1080x1920: TikTok drafts fail to open"); }
  else warnings.push("media dimensions unknown");
  if (md.disclosure.aiGenerated === undefined) errors.push("AI-generated disclosure must be explicit");
  if (md.disclosure.aiGenerated && !/AI|dijana/i.test(md.caption) && platform !== "youtube") warnings.push("AI disclosure flag set but caption has no visible disclosure");
  if (md.disclosure.paidPromotion && md.visibility === "private") warnings.push("branded content cannot be private on TikTok");
  if (md.rights && !md.rights.musicLicensed) warnings.push("music licence not confirmed for this platform");
  if (platform === "instagram") warnings.push("verify the account is Instagram professional (Business/Creator)");
  if (platform === "tiktok" && md.visibility === "public") warnings.push("direct public posting may be refused if the TikTok client is unaudited (private-only)");
  return { ok: errors.length === 0, errors, warnings };
}
