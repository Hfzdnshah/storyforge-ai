import fs from "node:fs"; import { spawn } from "node:child_process";
import { run, ffprobe } from "./ffmpeg.js"; import { contrast } from "./variants.js";

/**
 * Reference analyzer: reads a video or image YOU supply and reports abstract look statistics (dominant colours, brightness, pacing).
 * Nothing from the reference is copied or stored in a style; the output only SUGGESTS a built-in style and caption settings.
 */
export interface Swatch { hex: string; share: number }
export interface ReferenceReport {
  kind: "video" | "image"; width: number; height: number; durationSec?: number; vertical: boolean;
  colours: Swatch[]; brightness: "dark" | "mid" | "bright"; saturation: "muted" | "balanced" | "vivid"; meanLuma: number;
  pacing?: { cutsPerSec: number; label: "slow" | "medium" | "fast" };
  suggestion: { baseId: string; reason: string; overrides: { palette: { captionPlate: string; captionText: string }; motion: { transitionFrames: number } }; notes: string[] };
}
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp"]), VIDEO_EXT = new Set([".mp4", ".mov", ".webm", ".m4v", ".mkv"]);
export const REFERENCE_EXT = new Set([...IMAGE_EXT, ...VIDEO_EXT]); export const MAX_REFERENCE_BYTES = 64 * 1024 * 1024; const MAX_SEC = 3600;

const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
const rgbOf = (h: string) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const luma = (r: number, g: number, b: number) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

/** Plain k-means over RGB pixels (deterministic seeding from evenly spaced samples). */
export function dominantColours(px: Uint8Array, k = 5, iters = 8): Swatch[] {
  const n = Math.floor(px.length / 3); if (!n) return []; k = Math.min(k, n);
  let cs = Array.from({ length: k }, (_, i) => { const o = Math.floor(((i + 0.5) / k) * n) * 3; return [px[o], px[o + 1], px[o + 2]]; });
  const cnt = new Array(k).fill(0);
  for (let it = 0; it < iters; it++) {
    const sum = Array.from({ length: k }, () => [0, 0, 0]); cnt.fill(0);
    for (let i = 0; i < n; i++) { const r = px[i * 3], g = px[i * 3 + 1], b = px[i * 3 + 2]; let bi = 0, bd = Infinity; for (let j = 0; j < k; j++) { const d = (r - cs[j][0]) ** 2 + (g - cs[j][1]) ** 2 + (b - cs[j][2]) ** 2; if (d < bd) { bd = d; bi = j; } } sum[bi][0] += r; sum[bi][1] += g; sum[bi][2] += b; cnt[bi]++; }
    cs = cs.map((c, j) => cnt[j] ? [sum[j][0] / cnt[j], sum[j][1] / cnt[j], sum[j][2] / cnt[j]] : c);
  }
  return cs.map((c, j) => ({ hex: hex(c[0], c[1], c[2]), share: cnt[j] / n })).filter(s => s.share > 0).sort((a, b) => b.share - a.share);
}
/** Readable caption colours against the reference: plate = the darkest strong colour, pushed darker; text = white or near-black, whichever reads better (>= 4.5:1 or the best available). */
export function captionColours(sw: Swatch[]): { captionPlate: string; captionText: string } {
  const base = [...sw].sort((a, b) => luma(...(rgbOf(a.hex) as [number, number, number])) - luma(...(rgbOf(b.hex) as [number, number, number])))[0]?.hex ?? "#1d1d1d";
  const [r, g, b] = rgbOf(base); const plate = hex(r * 0.45, g * 0.45, b * 0.45); const white = "#ffffff", ink = "#111111";
  return { captionPlate: plate, captionText: contrast(plate, white) >= contrast(plate, ink) ? white : ink };
}
/** Heuristic, labelled as such: maps brightness, saturation and pacing onto the closest built-in look. Never a claim of similarity to the reference's artwork. */
export function suggestBase(brightness: ReferenceReport["brightness"], saturation: ReferenceReport["saturation"], fast: boolean): { baseId: string; reason: string } {
  if (brightness === "dark") return saturation === "vivid" ? { baseId: "SF03", reason: "dark with strong colours: Circuit Chalk (dark board, bright accents)" } : { baseId: "SF02", reason: "dark and moody: Midnight Dossiers" };
  if (brightness === "bright") return { baseId: "SF04", reason: "light and soft: Tiny Clay Town (pastel)" };
  return fast && saturation === "vivid" ? { baseId: "SF03", reason: "mid-tone, vivid and fast: Circuit Chalk" } : { baseId: "SF01", reason: "warm mid-tones: Lantern Fables" };
}

function rawFrames(file: string, vf: string, frames: number): Promise<Buffer> {
  return new Promise((res, rej) => {
    const p = spawn("ffmpeg", ["-v", "error", "-i", file, "-vf", vf, "-frames:v", String(frames), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]); const chunks: Buffer[] = []; let err = "";
    const t = setTimeout(() => p.kill("SIGKILL"), 60_000); p.stdout.on("data", d => chunks.push(d)); p.stderr.on("data", d => (err = (err + d).slice(-500)));
    p.on("error", e => { clearTimeout(t); rej(e); }); p.on("close", c => { clearTimeout(t); c === 0 ? res(Buffer.concat(chunks)) : rej(new Error("could not decode the reference: " + err.trim())); });
  });
}

export async function analyzeReference(file: string, ext: string): Promise<ReferenceReport> {
  if (!REFERENCE_EXT.has(ext.toLowerCase())) throw new Error("unsupported reference type (png, jpg, webp, mp4, mov, webm, mkv)");
  const st = fs.statSync(file); if (!st.isFile() || st.size > MAX_REFERENCE_BYTES) throw new Error("reference must be a file under 64 MB");
  let pr: any; try { pr = await ffprobe(file); } catch { throw new Error("not a readable image or video"); }
  const v = pr.streams?.find((s: any) => s.codec_type === "video"); if (!v?.width || !v?.height) throw new Error("no picture found in the reference");
  const isImage = IMAGE_EXT.has(ext.toLowerCase()); const dur = isImage ? undefined : parseFloat(pr.format?.duration);
  if (!isImage && (!Number.isFinite(dur!) || dur! < 0.5 || dur! > MAX_SEC)) throw new Error("reference video must be between 0.5 s and 60 min");
  const W = 48, H = 84, N = isImage ? 1 : 10;
  const vf = isImage ? `scale=${W}:${H}:flags=area` : `fps=${N / dur!},scale=${W}:${H}:flags=area`;
  const buf = await rawFrames(file, vf, N); if (buf.length < W * H * 3) throw new Error("could not sample the reference");
  const px = new Uint8Array(buf.buffer, buf.byteOffset, buf.length - (buf.length % 3));
  let sum = 0, sat = 0; const n = px.length / 3; for (let i = 0; i < n; i++) { const r = px[i * 3], g = px[i * 3 + 1], b = px[i * 3 + 2]; sum += luma(r, g, b); const mx = Math.max(r, g, b), mn = Math.min(r, g, b); sat += (mx - mn) / 255; } // chroma, not HSV saturation: a dark navy must not count as "vivid"
  const meanLuma = sum / n, meanSat = sat / n; const brightness = meanLuma < 0.3 ? "dark" : meanLuma > 0.62 ? "bright" : "mid"; const saturation = meanSat < 0.12 ? "muted" : meanSat > 0.3 ? "vivid" : "balanced";
  const colours = dominantColours(px, 5);
  let pacing: ReferenceReport["pacing"];
  if (!isImage) { const r = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vf", "select='gt(scene,0.3)',showinfo", "-an", "-f", "null", "-"]); const cuts = (r.stderr.match(/pts_time:/g) ?? []).length; const cps = cuts / dur!; pacing = { cutsPerSec: +cps.toFixed(3), label: cps < 0.12 ? "slow" : cps < 0.4 ? "medium" : "fast" }; }
  const fast = pacing?.label === "fast"; const base = suggestBase(brightness, saturation, fast);
  const fade = pacing ? (pacing.label === "fast" ? 3 : pacing.label === "medium" ? 6 : 10) : 6;
  const notes = ["Only caption colours and the scene fade can be matched; scene artwork stays the built-in style's.", ...(v.width >= v.height ? ["The reference is not vertical; your videos are 9:16."] : []), ...(isImage ? ["A still image has no pacing, so the fade keeps the default."] : [])];
  return { kind: isImage ? "image" : "video", width: v.width, height: v.height, ...(dur ? { durationSec: +dur.toFixed(1) } : {}), vertical: v.height > v.width, colours, brightness, saturation, meanLuma: +meanLuma.toFixed(3), ...(pacing ? { pacing } : {}),
    suggestion: { ...base, overrides: { palette: captionColours(colours), motion: { transitionFrames: fade } }, notes } };
}
