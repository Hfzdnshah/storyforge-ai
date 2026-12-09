import type { Script } from "../schema/index.js";
export interface TLScene { id: string; start: number; end: number; motif: string; seed: number; captions: { start: number; end: number; text: string }[]; narration: string }
export interface Timeline { fps: number; width: number; height: number; totalFrames: number; scenes: TLScene[]; captionAccuracy: "estimated-from-word-count" | "measured" }
const MOTIFS = ["run", "discover", "dilemma", "choice", "resolve"];
export function splitCaption(text: string, frames: number, maxWords = 7): { start: number; end: number; text: string }[] {
  const words = text.split(/\s+/).filter(Boolean); if (!words.length) return [];
  // 1) clauses at punctuation; 2) balanced split of any clause longer than maxWords; 3) merge short neighbours
  const clauses = text.split(/(?<=[,.;:?!])\s+/).map(c => c.split(/\s+/).filter(Boolean)).filter(c => c.length);
  let chunks: string[][] = [];
  for (const c of clauses) { if (c.length <= maxWords) chunks.push(c); else { const n = Math.ceil(c.length / maxWords), sz = Math.ceil(c.length / n); for (let i = 0; i < c.length; i += sz) chunks.push(c.slice(i, i + sz)); } }
  const merged: string[][] = [];
  for (const c of chunks) { const last = merged[merged.length - 1]; if (last && last.length + c.length <= maxWords && (last.length < 3 || c.length < 3)) last.push(...c); else merged.push([...c]); }
  chunks = merged;
  const total = words.length; let acc = 0; const out = []; let prev = 0;
  for (let i = 0; i < chunks.length; i++) { acc += chunks[i].length; const end = i === chunks.length - 1 ? frames : Math.round((acc / total) * frames); const e = Math.max(end, prev + 1); out.push({ start: prev, end: e, text: chunks[i].join(" ") }); prev = e; }
  return out;
}
export function buildTimeline(script: Script, opts: { fps: number; width: number; height: number; seed: number }): Timeline {
  const scenes = [...script.scenes].sort((a, b) => a.order - b.order); let cursor = 0; const out: TLScene[] = [];
  scenes.forEach((s, i) => {
    const start = cursor, end = cursor + s.targetFrames; cursor = end;
    const motif = s.motif ?? MOTIFS[Math.min(i, MOTIFS.length - 1)] ?? "resolve";
    out.push({ id: s.id, start, end, motif: i === scenes.length - 1 && scenes.length > 1 ? "resolve" : motif, seed: (opts.seed + i * 7919) >>> 0, captions: splitCaption(s.captionText || s.narration, s.targetFrames), narration: s.narration });
  });
  if (cursor !== script.totalFrames) throw new Error(`script totalFrames ${script.totalFrames} != sum of scene frames ${cursor}`);
  return { fps: opts.fps, width: opts.width, height: opts.height, totalFrames: cursor, scenes: out, captionAccuracy: "estimated-from-word-count" };
}
export function trimTimeline(tl: Timeline, frames: number): Timeline {
  const n = Math.min(frames, tl.totalFrames); const scenes: TLScene[] = [];
  for (const s of tl.scenes) { if (s.start >= n) break; const end = Math.min(s.end, n); const dur = end - s.start;
    scenes.push({ ...s, end, captions: s.captions.filter(c => c.start < dur).map(c => ({ ...c, end: Math.min(c.end, dur) })) }); }
  return { ...tl, totalFrames: n, scenes };
}
export function toSrt(tl: Timeline): string {
  const t = (f: number) => { const ms = Math.round((f / tl.fps) * 1000); const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60, x = ms % 1000; const p = (n: number, l = 2) => String(n).padStart(l, "0"); return `${p(h)}:${p(m)}:${p(s)},${p(x, 3)}`; };
  let i = 1; const out: string[] = [];
  for (const s of tl.scenes) for (const c of s.captions) out.push(`${i++}\n${t(s.start + c.start)} --> ${t(s.start + c.end)}\n${c.text}\n`);
  return out.join("\n");
}
