import { PLATFORM_RULES, sanitizeHashtags } from "./metadata.js";
import { PLATFORMS, type Platform } from "./provider.js";

/** What we know about the video. `estimated` = from the plan, not a rendered file. */
export interface FitMedia { durationMs?: number; width?: number; height?: number; sizeBytes?: number; estimated?: boolean }
export interface FitText { caption?: string; hashtags?: string[] }
export type FitStatus = "ok" | "warn" | "blocked";
export interface PlatformFit { platform: Platform; status: FitStatus; problems: string[]; warnings: string[]; limits: { maxDurationSec: number; maxMB: number; maxHashtags: number; maxCaption: number } }

const sec = (ms: number) => Math.round(ms / 100) / 10;
/**
 * Does this video fit each platform's published limits? Pure and local. Problems stop a post (the publishing validator would refuse it);
 * warnings are things to know. Limits come from PLATFORM_RULES (provider docs). Unknown values are never guessed: they produce a warning, not a pass.
 */
export function platformFit(media: FitMedia, text: FitText = {}): PlatformFit[] {
  return PLATFORMS.map(platform => {
    const r = PLATFORM_RULES[platform]; const problems: string[] = [], warnings: string[] = [];
    if (media.durationMs === undefined) warnings.push("length not known yet");
    else if (media.durationMs < r.minDurationMs) problems.push(`too short: ${sec(media.durationMs)}s (minimum ${r.minDurationMs / 1000}s)`);
    else if (media.durationMs > r.maxDurationMs) problems.push(`too long: ${sec(media.durationMs)}s (maximum ${r.maxDurationMs / 1000}s). Shorten the scenes or the recording.`);
    if (media.width && media.height) {
      const ratio = media.width / media.height;
      if (platform === "youtube" ? ratio > 1 : Math.abs(ratio - 9 / 16) > 0.02) problems.push(`${media.width}x${media.height} is not vertical 9:16`);
      else if (platform === "tiktok" && (media.width > 1080 || media.height > 1920)) warnings.push("larger than 1080x1920");
      if (media.height < 1280) warnings.push(`low resolution (${media.width}x${media.height}); platforms may soften it`);
    } else warnings.push("size in pixels not known yet");
    if (media.sizeBytes !== undefined) { if (media.sizeBytes > r.maxBytes) problems.push(`file is ${(media.sizeBytes / 1024 ** 2).toFixed(0)} MB (maximum ${Math.round(r.maxBytes / 1024 ** 2)} MB)`); }
    else warnings.push("file size not known yet");
    if (text.caption !== undefined && Array.from(text.caption).length > r.maxCaption) problems.push(`caption is ${Array.from(text.caption).length} characters (maximum ${r.maxCaption})`);
    if (text.hashtags) { const kept = sanitizeHashtags(text.hashtags, r.maxHashtags).length; if (text.hashtags.length > kept) warnings.push(`only ${r.maxHashtags} hashtags are used here; ${text.hashtags.length - kept} will be dropped`); }
    if (media.estimated) warnings.push("estimate from the plan; confirm after the final render");
    return { platform, status: problems.length ? "blocked" : warnings.length ? "warn" : "ok", problems, warnings, limits: { maxDurationSec: r.maxDurationMs / 1000, maxMB: Math.round(r.maxBytes / 1024 ** 2), maxHashtags: r.maxHashtags, maxCaption: r.maxCaption } } as PlatformFit;
  });
}
