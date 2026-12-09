import fs from "node:fs"; import path from "node:path";
import { run, ffprobe } from "../renderer/ffmpeg.js";

export interface KenBurnsSpec {
  files: string[];               // absolute image paths
  slotFrames: number[];          // visible frames per image (sum = output frames)
  crossfadeFrames: number;       // overlap between neighbours; clamped to half the shortest slot
  width: number; height: number; fps: number;
  zoom: number;                  // end zoom factor, 1.0 = no zoom, e.g. 1.15
  pan: boolean; seed: number; crf: number;
  out: string; signal?: AbortSignal;
}
export const MAX_STILLS = 80;
const f4 = (n: number) => n.toFixed(5);

const patterns = (s: number) => [
  { zs: 1, ze: s, xa: .5, xb: .5, ya: .5, yb: .5 },       // push in, centered
  { zs: s, ze: 1, xa: 1, xb: 0, ya: .5, yb: .5 },         // pull out, drift left
  { zs: s, ze: s, xa: 0, xb: 1, ya: .4, yb: .6 },         // pan right
  { zs: 1, ze: s, xa: 0, xb: 0.15, ya: 0, yb: 0.15 },     // push in toward top-left
];

/** Builds the ffmpeg args (exported for tests). Pure ffmpeg: no GPU, no extra deps. */
export function kenBurnsArgs(sp: KenBurnsSpec): { args: string[]; totalFrames: number; crossfade: number } {
  const n = sp.files.length;
  if (!n || n > MAX_STILLS) throw new Error(`need 1..${MAX_STILLS} images, got ${n}`);
  if (sp.slotFrames.length !== n) throw new Error("slotFrames length must equal number of images");
  const W = sp.width - (sp.width % 2), H = sp.height - (sp.height % 2);
  const minSlot = Math.min(...sp.slotFrames); if (minSlot < 2) throw new Error("each image needs >= 2 frames");
  const cf = n > 1 ? Math.max(0, Math.min(sp.crossfadeFrames, Math.floor(minSlot / 2))) : 0;
  const total = sp.slotFrames.reduce((a, b) => a + b, 0);
  const s = Math.max(1, Math.min(sp.zoom, 2));
  const pats = patterns(s);
  const args = ["-y", "-v", "error"];
  const parts: string[] = [];
  sp.files.forEach((f, i) => {
    args.push("-i", f);
    const D = sp.slotFrames[i] + (i < n - 1 ? cf : 0); const dm = Math.max(1, D - 1);
    const p = pats[(i + sp.seed) % pats.length]; const pan = sp.pan;
    const z = `${f4(p.zs)}+(${f4(p.ze - p.zs)})*on/${dm}`;
    const px = pan ? `(${f4(p.xa)}+(${f4(p.xb - p.xa)})*on/${dm})` : "0.5", py = pan ? `(${f4(p.ya)}+(${f4(p.yb - p.ya)})*on/${dm})` : "0.5";
    parts.push(`[${i}:v]scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase,crop=${W * 2}:${H * 2},setsar=1,zoompan=z='${z}':x='(iw-iw/zoom)*${px}':y='(ih-ih/zoom)*${py}':d=${D}:s=${W}x${H}:fps=${sp.fps},format=yuv420p[v${i}]`);
  });
  let last = "v0", acc = 0;
  for (let i = 1; i < n; i++) {
    acc += sp.slotFrames[i - 1];
    parts.push(`[${last}][v${i}]xfade=transition=fade:duration=${f4(cf / sp.fps)}:offset=${f4(acc / sp.fps)}[x${i}]`);
    last = `x${i}`;
  }
  parts.push(`[${last}]fps=${sp.fps},tpad=stop_mode=clone:stop=${cf + 4},setsar=1[outv]`);
  args.push("-filter_complex", parts.join(";"), "-map", "[outv]", "-frames:v", String(total), "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", String(sp.crf), "-pix_fmt", "yuv420p", "-r", String(sp.fps), "-movflags", "+faststart", sp.out);
  return { args, totalFrames: total, crossfade: cf };
}

export async function renderKenBurns(sp: KenBurnsSpec): Promise<{ frames: number; width: number; height: number; durationMs: number; crossfade: number }> {
  const { args, totalFrames, crossfade } = kenBurnsArgs(sp);
  for (const f of sp.files) if (!fs.existsSync(f)) throw new Error(`image not found: ${path.basename(f)}`);
  fs.mkdirSync(path.dirname(sp.out), { recursive: true });
  const r = await run("ffmpeg", args, { signal: sp.signal });
  if (r.code !== 0) throw new Error("ffmpeg ken-burns failed: " + r.stderr.slice(-600));
  const pr = await ffprobe(sp.out); const v = pr.streams.find((s: any) => s.codec_type === "video");
  return { frames: totalFrames, width: v.width, height: v.height, durationMs: Math.round(parseFloat(pr.format.duration) * 1000), crossfade };
}
