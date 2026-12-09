import type { Script } from "../schema/index.js";
export interface TLScene { id: string; start: number; end: number; motif: string; seed: number; captions: { start: number; end: number; text: string }[]; narration: string }
export type CaptionAccuracy = "estimated-from-word-count" | "measured-speech-span-word-proportional" | "measured-from-tts-scene-durations";
export interface Timeline { fps: number; width: number; height: number; totalFrames: number; scenes: TLScene[]; captionAccuracy: CaptionAccuracy }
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
    out.push({ id: s.id, start, end, motif: i === scenes.length - 1 && scenes.length > 1 ? "resolve" : motif, seed: (opts.seed + i * 7919 + (s.variant ?? 0) * 104729) >>> 0, captions: splitCaption(s.captionText || s.narration, s.targetFrames), narration: s.narration });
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

/** Real voice timing, in absolute seconds on the timeline clock. sceneSpans (TTS) beat a single speech span (imported voice). */
export interface VoiceTiming { sceneSpans?: { id: string; startSec: number; endSec: number }[]; speech?: { startSec: number; endSec: number } }
const wc = (t: string) => t.split(/\s+/).filter(Boolean).length;
/**
 * Re-time captions to measured voice durations. Within each scene the existing caption chunks are spread over the
 * measured speech window proportionally to their word counts (the voice file carries no per-word timestamps, so this
 * is NOT word-level alignment). Scenes without a usable window keep their estimated captions. Scene frames never change.
 */
export function alignTimelineToVoice(tl: Timeline, v: VoiceTiming): Timeline {
  const wins = new Map<string, [number, number]>();
  if (v.sceneSpans?.length) for (const s of v.sceneSpans) wins.set(s.id, [s.startSec, s.endSec]);
  else if (v.speech && v.speech.endSec > v.speech.startSec) {
    const ws = tl.scenes.map(s => wc(s.narration) || s.captions.reduce((n, c) => n + wc(c.text), 0)); const total = ws.reduce((a, b) => a + b, 0); let acc = 0;
    if (total) tl.scenes.forEach((s, i) => { const d = v.speech!.endSec - v.speech!.startSec; wins.set(s.id, [v.speech!.startSec + (acc / total) * d, v.speech!.startSec + ((acc + ws[i]) / total) * d]); acc += ws[i]; });
  }
  let changed = false;
  const scenes = tl.scenes.map(s => {
    const w = wins.get(s.id); if (!w || !s.captions.length) return s;
    const dur = s.end - s.start; const a = Math.max(0, Math.round(Math.max(w[0], s.start / tl.fps) * tl.fps) - s.start), b = Math.min(dur, Math.round(Math.min(w[1], s.end / tl.fps) * tl.fps) - s.start);
    if (b - a < s.captions.length) return s;
    const ws = s.captions.map(c => Math.max(1, wc(c.text))), total = ws.reduce((x, y) => x + y, 0); let acc = 0, prev = a; const out = [];
    for (let i = 0; i < s.captions.length; i++) { acc += ws[i]; const left = s.captions.length - 1 - i; const end = i === s.captions.length - 1 ? b : Math.min(b - left, Math.max(prev + 1, a + Math.round((acc / total) * (b - a)))); out.push({ start: prev, end, text: s.captions[i].text }); prev = end; }
    changed = true; return { ...s, captions: out };
  });
  if (!changed) return tl;
  return { ...tl, scenes, captionAccuracy: v.sceneSpans?.length ? "measured-from-tts-scene-durations" : "measured-speech-span-word-proportional" };
}
