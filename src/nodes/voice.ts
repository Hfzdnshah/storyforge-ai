import fs from "node:fs"; import path from "node:path"; import { z } from "zod";
import { registerNode } from "../runtime/registry.js";
import type { NodeDefinition, ExecContext } from "../runtime/types.js";
import type { AssetRef } from "../schema/index.js";
import { run, ffprobe } from "../renderer/ffmpeg.js";
import { alignTimelineToVoice, type Timeline, type VoiceTiming } from "./timeline.js";
import { tagScene } from "../comfy/retry.js";
import { getTtsAdapter, ttsDoctor } from "./tts.js";

export { ttsDoctor };
const caps = (o: Partial<NodeDefinition["capabilities"]> = {}) => ({ cpu: true, gpu: false, network: false, paid: false, mutates: false, cacheable: true, ...o });
const AUDIO_EXT = new Set([".wav", ".mp3", ".m4a", ".flac", ".ogg", ".opus", ".aac"]);
const MAX_BYTES = 200 * 1024 * 1024, MIN_SEC = 0.5, MAX_SEC = 1800;

/** Resolve a user-supplied audio path; must be a regular file whose REAL path (symlinks resolved) is inside dataRoot. */
export function resolveVoicePath(dataRoot: string, file: string): string {
  if (!file || file.includes("\0")) throw new Error("invalid voice file path");
  const root = fs.realpathSync(dataRoot); const cand = path.resolve(dataRoot, file);
  let real: string; try { real = fs.realpathSync(cand); } catch { throw new Error(`voice file not found inside project data dir: ${file}`); }
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`voice file must be inside the project data dir (${file})`);
  const st = fs.statSync(real); if (!st.isFile()) throw new Error("voice path is not a regular file");
  if (!AUDIO_EXT.has(path.extname(real).toLowerCase())) throw new Error(`unsupported audio extension '${path.extname(real)}' (allowed: ${[...AUDIO_EXT].join(" ")})`);
  if (st.size > MAX_BYTES) throw new Error("voice file too large (>200 MB)");
  return real;
}
/** ffprobe gate: needs an audio stream and a sane duration. Returns duration seconds. */
export async function probeVoice(file: string): Promise<{ durationSec: number; codec: string; sampleRate: number; channels: number }> {
  let pr: any; try { pr = await ffprobe(file); } catch (e) { throw new Error("ffprobe rejected the voice file (not decodable audio): " + (e as Error).message.slice(0, 200)); }
  const a = pr.streams?.find((s: any) => s.codec_type === "audio"); if (!a) throw new Error("voice file has no audio stream");
  const d = parseFloat(a.duration ?? pr.format?.duration); if (!Number.isFinite(d) || d < MIN_SEC) throw new Error(`voice duration ${d}s is below the ${MIN_SEC}s minimum`); if (d > MAX_SEC) throw new Error(`voice duration ${d.toFixed(0)}s exceeds ${MAX_SEC}s`);
  return { durationSec: d, codec: a.codec_name, sampleRate: Number(a.sample_rate), channels: Number(a.channels) };
}
/** Two-pass EBU R128 loudnorm to a 44.1 kHz stereo 16-bit WAV. */
export async function loudnorm(src: string, out: string, o: { lufs: number; tp: number; signal?: AbortSignal; trimToSec?: number }): Promise<{ inputLufs: number }> {
  const base = `loudnorm=I=${o.lufs}:TP=${o.tp}:LRA=11`;
  const p1 = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", src, "-vn", "-af", `${base}:print_format=json`, "-f", "null", "-"], { signal: o.signal });
  const m = /\{[^{}]*"input_i"[^{}]*\}/.exec(p1.stderr); if (p1.code !== 0 || !m) throw new Error("loudness analysis failed: " + p1.stderr.slice(-300));
  const j = JSON.parse(m[0]); const ii = parseFloat(j.input_i); if (!Number.isFinite(ii) || ii < -69) throw new Error("voice file is silent (no measurable loudness)");
  const f = `${base}:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}:measured_thresh=${j.input_thresh}:offset=${j.target_offset}:linear=true,aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=stereo`;
  const r = await run("ffmpeg", ["-y", "-v", "error", "-i", src, "-vn", "-map", "0:a:0", "-af", f, "-ar", "44100", ...(o.trimToSec ? ["-t", String(o.trimToSec)] : []), out], { signal: o.signal });
  if (r.code !== 0) throw new Error("loudness normalisation failed: " + r.stderr.slice(-300)); return { inputLufs: ii };
}
/** Leading/trailing silence trim points (seconds) via silencedetect. */
export async function speechSpan(file: string, durationSec: number, signal?: AbortSignal): Promise<{ startSec: number; endSec: number }> {
  const r = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", "silencedetect=noise=-40dB:d=0.2", "-f", "null", "-"], { signal });
  const starts = [...r.stderr.matchAll(/silence_start: (-?[\d.]+)/g)].map(x => Math.max(0, parseFloat(x[1]))); const ends = [...r.stderr.matchAll(/silence_end: ([\d.]+)/g)].map(x => parseFloat(x[1]));
  let startSec = 0, endSec = durationSec;
  if (starts.length && starts[0] < 0.01 && ends.length) startSec = ends[0];
  const last = starts.at(-1); if (last !== undefined && last > startSec + 0.05 && (ends.length < starts.length || ends.at(-1)! >= durationSec - 0.05)) endSec = last;
  if (endSec <= startSec) { startSec = 0; endSec = durationSec; } return { startSec: +startSec.toFixed(3), endSec: +endSec.toFixed(3) };
}
const durOf = async (f: string) => parseFloat((await ffprobe(f)).format.duration);

registerNode({ type: "voice.import", version: 1, label: "Imported Voice", category: "Audio", description: "Imports a user-supplied narration file from inside the project data dir: path-validated, ffprobe-checked, loudness-normalised (EBU R128). Measures the real speech span for caption timing.",
  inputs: [], outputs: [{ key: "voice", type: "AUDIO" }],
  paramsSchema: z.object({ file: z.string().min(1).max(500), targetLufs: z.number().min(-30).max(-10).default(-16), truePeak: z.number().min(-6).max(-0.5).default(-1.5) }),
  capabilities: caps({ cacheable: false }),
  async execute(ctx, _i, p) {
    const src = resolveVoicePath(ctx.dataRoot, p.file); const info = await probeVoice(src);
    const out = path.join(ctx.tmpDir(), "voice-norm.wav"); const { inputLufs } = await loudnorm(src, out, { lufs: p.targetLufs, tp: p.truePeak, signal: ctx.signal });
    const dur = await durOf(out); const speech = await speechSpan(out, dur, ctx.signal);
    ctx.log(`voice imported: ${dur.toFixed(2)}s, input ${inputLufs.toFixed(1)} LUFS -> ${p.targetLufs}; speech ${speech.startSec}-${speech.endSec}s`);
    return { voice: await ctx.storeFile(out, { mime: "audio/wav", ext: "wav", durationMs: Math.round(dur * 1000), origin: "imported-by-user", license: "user-supplied (owner responsible for rights)", meta: { kind: "voice", source: "imported", sourceFile: path.basename(src), sourceCodec: info.codec, inputLufs, targetLufs: p.targetLufs, speech } }) }; } });

registerNode({ type: "voice.tts_local", version: 1, label: "Local TTS Voice", category: "Audio", description: "Synthesises each scene's narration with a locally installed engine (espeak-ng or piper) and places it at the scene start. Fails with a clear 'not installed' error if the engine is absent; never downloads anything.",
  inputs: [{ key: "timeline", type: "TIMELINE", required: true }], outputs: [{ key: "voice", type: "AUDIO" }],
  paramsSchema: z.object({ engine: z.enum(["espeak-ng", "piper"]).default("espeak-ng"), voice: z.string().max(40).optional(), wpm: z.number().min(80).max(300).default(150), model: z.string().max(500).optional(), targetLufs: z.number().min(-30).max(-10).default(-16), truePeak: z.number().min(-6).max(-0.5).default(-1.5) }),
  capabilities: caps(),
  async execute(ctx, i, p) {
    const tl = i.timeline as Timeline; const ad = getTtsAdapter(p.engine); const pathEnv = (ctx.services as any).ttsPath as string | undefined;
    const det = await ad.detect(pathEnv); if (det.status !== "installed") throw new Error(`TTS engine '${p.engine}' is not installed: ${det.detail}`);
    let modelPath: string | undefined; if (p.model) modelPath = resolveInside(ctx, p.model);
    const dir = ctx.tmpDir(); const parts: { id: string; file: string; startSec: number; maxSec: number; durSec: number }[] = []; const overruns: string[] = [];
    for (const [k, s] of tl.scenes.entries()) {
      const text = s.narration.trim(); if (!text) continue; const f = path.join(dir, `s${k}.wav`);
      try { await ad.synthesize(text, f, { voice: p.voice, wpm: p.wpm, modelPath, signal: ctx.signal, pathEnv }); } catch (e) { throw tagScene(e, s.id); } const durSec = await durOf(f);
      const maxSec = (s.end - s.start) / tl.fps; if (durSec > maxSec) { overruns.push(s.id); ctx.log(`scene ${s.id}: speech ${durSec.toFixed(2)}s exceeds scene ${maxSec.toFixed(2)}s; clipped`); }
      parts.push({ id: s.id, file: f, startSec: s.start / tl.fps, maxSec, durSec }); ctx.progress((k + 1) / tl.scenes.length, `tts scene ${s.id}`);
    }
    if (!parts.length) throw new Error("no narration text in any scene");
    const total = tl.totalFrames / tl.fps; const args = ["-y", "-v", "error"]; parts.forEach(x => args.push("-i", x.file));
    const fc = parts.map((x, k) => `[${k}:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${x.maxSec.toFixed(4)},adelay=${Math.round(x.startSec * 1000)}:all=1[v${k}]`).join(";") + `;${parts.map((_, k) => `[v${k}]`).join("")}amix=inputs=${parts.length}:normalize=0:duration=longest,apad,atrim=0:${total.toFixed(4)}[o]`;
    const raw = path.join(dir, "raw.wav"); const r = await run("ffmpeg", [...args, "-filter_complex", fc, "-map", "[o]", "-ar", "44100", raw], { signal: ctx.signal }); if (r.code !== 0) throw new Error("tts placement failed: " + r.stderr.slice(-300));
    const out = path.join(dir, "voice-norm.wav"); await loudnorm(raw, out, { lufs: p.targetLufs, tp: p.truePeak, signal: ctx.signal });
    const sceneSpans = parts.map(x => ({ id: x.id, startSec: +x.startSec.toFixed(4), endSec: +(x.startSec + Math.min(x.durSec, x.maxSec)).toFixed(4) }));
    return { voice: await ctx.storeFile(out, { mime: "audio/wav", ext: "wav", durationMs: Math.round(total * 1000), origin: `local-tts:${p.engine}`, license: "synthesised locally; check the voice model's own licence", meta: { kind: "voice", source: "tts", engine: p.engine, engineVersion: det.version, targetLufs: p.targetLufs, sceneSpans, overruns } }) }; } });
function resolveInside(ctx: ExecContext, rel: string): string { const root = fs.realpathSync(ctx.dataRoot); const real = fs.realpathSync(path.resolve(ctx.dataRoot, rel)); if (real !== root && !real.startsWith(root + path.sep)) throw new Error("model path must be inside the project data dir"); return real; }

registerNode({ type: "voice.align_captions", version: 1, label: "Align Captions to Voice", category: "Timeline", description: "Re-times caption chunks to measured voice durations (TTS per-scene durations, or the measured speech span of an imported file spread by word count). Sets the manifest caption label accordingly.",
  inputs: [{ key: "timeline", type: "TIMELINE", required: true }, { key: "voice", type: "AUDIO", required: true }], outputs: [{ key: "timeline", type: "TIMELINE" }], paramsSchema: z.object({}), capabilities: caps(),
  async execute(_c, i) { const v = i.voice as AssetRef; const m = (v.meta ?? {}) as VoiceTiming; return { timeline: alignTimelineToVoice(i.timeline as Timeline, { sceneSpans: m.sceneSpans, speech: m.speech }) }; } });

registerNode({ type: "voice.mix", version: 1, label: "Mix Voice + Bed", category: "Audio", description: "Mixes normalised voice over an optional ambient bed (bed ducked under speech), limited to avoid clipping, exactly timeline length.",
  inputs: [{ key: "timeline", type: "TIMELINE", required: true }, { key: "voice", type: "AUDIO", required: true }, { key: "bed", type: "AUDIO" }], outputs: [{ key: "audio", type: "AUDIO" }],
  paramsSchema: z.object({ voiceGain: z.number().min(0).max(2).default(1), bedGain: z.number().min(0).max(1).default(0.5), duck: z.boolean().default(true) }), capabilities: caps(),
  async execute(ctx, i, p) {
    const tl = i.timeline as Timeline, v = i.voice as AssetRef, b = i.bed as AssetRef | undefined; const total = tl.totalFrames / tl.fps; const out = path.join(ctx.tmpDir(), "mix.wav");
    const fmt = "aformat=sample_rates=44100:channel_layouts=stereo"; const lim = `alimiter=limit=0.89,atrim=0:${total.toFixed(4)},${fmt}`;
    const fc = b ? `[0:a]${fmt},volume=${p.voiceGain},apad,atrim=0:${total.toFixed(4)},asplit=2[v][sc];[1:a]${fmt},volume=${p.bedGain}${p.duck ? ",apad[bd];[bd][sc]sidechaincompress=threshold=0.05:ratio=6:attack=20:release=400[bk]" : "[bk]"};[v][bk]amix=inputs=2:normalize=0:duration=first,${lim}[o]`
      : `[0:a]${fmt},volume=${p.voiceGain},apad,${lim}[o]`;
    const r = await run("ffmpeg", ["-y", "-v", "error", "-i", ctx.absPath(v), ...(b ? ["-i", ctx.absPath(b)] : []), "-filter_complex", fc, "-map", "[o]", "-ar", "44100", out], { signal: ctx.signal });
    if (r.code !== 0) throw new Error("voice mix failed: " + r.stderr.slice(-300));
    return { audio: await ctx.storeFile(out, { mime: "audio/wav", ext: "wav", durationMs: Math.round(total * 1000), origin: "mix", license: v.license, meta: { kind: "mix", voiceSha: v.sha256, bedSha: b?.sha256 } }) }; } });

