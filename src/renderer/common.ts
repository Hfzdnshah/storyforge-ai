import { GlobalFonts, createCanvas, type Canvas } from "@napi-rs/canvas"; import path from "node:path"; import { fileURLToPath } from "node:url";
import type { Ctx, StyleSpec, SceneRender } from "./types.js";
const here = path.dirname(fileURLToPath(import.meta.url));
let fontsReady = false;
export function ensureFonts() {
  if (fontsReady) return; const d = path.resolve(here, "../../assets/fonts");
  for (const f of ["Inter-Regular.otf", "Inter-SemiBold.otf", "Inter-Bold.otf"]) GlobalFonts.registerFromPath(path.join(d, f), "Inter");
  fontsReady = true;
}
export function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
export const clamp = (x: number, a = 0, b = 1) => Math.max(a, Math.min(b, x));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const easeInOut = (t: number) => t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
export const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
export function wrapText(c: Ctx, text: string, maxW: number): string[] {
  const words = text.split(/\s+/).filter(Boolean); const lines: string[] = []; let cur = "";
  for (const w of words) { const t = cur ? cur + " " + w : w; if (c.measureText(t).width <= maxW || !cur) cur = t; else { lines.push(cur); cur = w; } }
  if (cur) lines.push(cur); return lines;
}
/** Generic caption overlay: honours safe margins, wraps, never exceeds maxLines (shrinks font if needed). */
export function drawCaption(c: Ctx, style: StyleSpec, scene: SceneRender, globalFrame: number) {
  const seg = scene.captions.find(s => globalFrame >= s.startFrame && globalFrame < s.endFrame); if (!seg) return;
  const W = 1080, H = 1920, m = style.caption.safeMargins;
  const maxW = W * (1 - 2 * m.side); let size = style.typography.size;
  let lines: string[];
  for (;;) { c.font = `${style.typography.weight} ${size}px Inter`; lines = wrapText(c, seg.text, maxW - 56); if (lines.length <= style.caption.maxLines || size < 30) break; size -= 4; }
  const lh = size * 1.28, boxH = lines.length * lh + 44;
  const boxW = Math.min(maxW, Math.max(...lines.map(l => c.measureText(l).width)) + 56);
  const a = Math.min(1, (globalFrame - seg.startFrame) / 6, (seg.endFrame - globalFrame) / 4);
  const bottom = H * (1 - m.bottom); const y0 = style.caption.position === "bottom" ? bottom - boxH : (H - boxH) / 2; const x0 = (W - boxW) / 2;
  c.save(); c.globalAlpha = clamp(a) * 0.82; c.fillStyle = style.palette.captionPlate ?? "#1d1410";
  c.beginPath(); c.roundRect(x0, y0, boxW, boxH, 28); c.fill();
  c.globalAlpha = clamp(a); c.fillStyle = style.palette.captionText ?? "#fff6e3"; c.textAlign = "center"; c.textBaseline = "middle";
  lines.forEach((l, i) => c.fillText(l, W / 2, y0 + 22 + lh * (i + 0.5)));
  c.restore();
}
export function makeCanvas(w: number, h: number): Canvas { return createCanvas(w, h); }
