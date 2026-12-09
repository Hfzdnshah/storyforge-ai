import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { z } from "zod";
import { createCanvas } from "@napi-rs/canvas";
import { registerNode } from "../runtime/registry.js"; import { stable, sha } from "../runtime/executor.js"; import { safeJoin } from "../runtime/assets.js";
import type { NodeDefinition, ExecContext } from "../runtime/types.js";
import { Script, type AssetRef } from "../schema/index.js";
import { getStyle, getRenderer } from "../renderer/styles.js"; import { ensureFonts, drawCaption } from "../renderer/common.js";
import type { StyleSpec } from "../renderer/types.js";
import { rawEncoder, run, ffprobe, fullDecode } from "../renderer/ffmpeg.js"; import { drawStill, loadImage } from "../renderer/stills.js";
import { buildTimeline, trimTimeline, toSrt, type Timeline } from "./timeline.js";

const caps = (o: Partial<NodeDefinition["capabilities"]> = {}) => ({ cpu: true, gpu: false, network: false, paid: false, mutates: false, cacheable: true, ...o });
const projectRoot = (ctx: ExecContext) => String((ctx.services as any).projectRoot ?? process.cwd());
const fileSha = (p: string) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const asset = (v: unknown) => v as AssetRef;

registerNode({ type: "core.load_script", version: 1, label: "Load Script JSON", category: "Inputs", description: "Loads a Script JSON file (project-relative path).",
  inputs: [], outputs: [{ key: "script", type: "SCRIPT" }], paramsSchema: z.object({ file: z.string().refine(f => !path.isAbsolute(f) && !f.includes(".."), "must be a relative path without ..") }), capabilities: caps(),
  fingerprint: p => { try { return fileSha(path.resolve(process.cwd(), p.file)); } catch { return "missing"; } },
  async execute(ctx, _i, p) { const abs = safeJoin(projectRoot(ctx), p.file); return { script: Script.parse(JSON.parse(fs.readFileSync(abs, "utf8"))) }; } });

registerNode({ type: "core.script_inline", version: 1, label: "Script (inline)", category: "Inputs", description: "Script JSON stored in the node params (used by Creator Mode).",
  inputs: [], outputs: [{ key: "script", type: "SCRIPT" }], paramsSchema: z.object({ script: Script }), capabilities: caps(),
  async execute(_c, _i, p) { return { script: p.script }; } });

registerNode({ type: "core.style_preset", version: 1, label: "Style Preset", category: "Style", description: "Selects an installed original style preset.",
  inputs: [], outputs: [{ key: "style", type: "STYLE" }], paramsSchema: z.object({ styleId: z.string() }), capabilities: caps(),
  fingerprint: p => { try { return sha(stable(getStyle(p.styleId))); } catch { return "missing"; } },
  async execute(_c, _i, p) { return { style: getStyle(p.styleId) }; } });

registerNode({ type: "core.scene_timeline", version: 1, label: "Scene Timeline", category: "Timeline", description: "Builds the frame timeline (integer frames, end-exclusive) and caption segments from a script.",
  inputs: [{ key: "script", type: "SCRIPT", required: true }, { key: "style", type: "STYLE", required: true }],
  outputs: [{ key: "timeline", type: "TIMELINE" }], paramsSchema: z.object({ fps: z.number().int().min(10).max(60).default(30), width: z.number().int().default(1080), height: z.number().int().default(1920), seed: z.number().int().default(42) }), capabilities: caps(),
  async execute(_c, i, p) { return { timeline: buildTimeline(i.script as any, p) }; } });

registerNode({ type: "core.timeline_opening", version: 1, label: "Opening Cut", category: "Timeline", description: "Trims a timeline to its opening seconds for the preview branch.",
  inputs: [{ key: "timeline", type: "TIMELINE", required: true }], outputs: [{ key: "timeline", type: "TIMELINE" }], paramsSchema: z.object({ seconds: z.number().min(2).max(15).default(8) }), capabilities: caps(),
  async execute(_c, i, p) { const tl = i.timeline as Timeline; return { timeline: trimTimeline(tl, Math.round(p.seconds * tl.fps)) }; } });

function drawFrame(style: StyleSpec, renderer: NonNullable<ReturnType<typeof getRenderer>>, scene: any, lf: number, c: any) {
  renderer.drawScene(c, style, scene, lf); drawCaption(c, style, scene, lf);
}
registerNode({ type: "core.storyboard", version: 1, label: "Storyboard Render", category: "Visual", description: "Renders one still per scene (up to 12, evenly spaced beyond that) for look approval.",
  inputs: [{ key: "timeline", type: "TIMELINE", required: true }, { key: "style", type: "STYLE", required: true }, { key: "stills", type: "IMAGE_LIST" }], outputs: [{ key: "boards", type: "STORYBOARD" }], paramsSchema: z.object({}), capabilities: caps(),
  fingerprint: () => "sb2",
  async execute(ctx, i, _p) {
    ensureFonts(); const tl = i.timeline as Timeline, style = i.style as StyleSpec, r = getRenderer(style.rendererKey)!;
    const n = tl.scenes.length; const picks = n <= 12 ? tl.scenes.map((_, k) => k) : Array.from({ length: 12 }, (_, k) => Math.round((k * (n - 1)) / 11)); const boards: AssetRef[] = [];
    const stills = i.stills as AssetRef[] | undefined;
    for (const idx of picks) { const s = tl.scenes[idx]; const dur = s.end - s.start; const cv = createCanvas(540, 960); const c = cv.getContext("2d"); c.scale(0.5, 0.5);
      const sc = { index: idx, count: tl.scenes.length, motif: s.motif, startFrame: 0, endFrame: dur, seed: s.seed, captions: s.captions.map(x => ({ startFrame: x.start, endFrame: x.end, text: x.text })) };
      if (stills?.[idx]) { drawStill(c, await loadImage(fs.readFileSync(ctx.absPath(stills[idx]))), Math.floor(dur * 0.6), dur, s.seed); drawCaption(c, style, sc, Math.floor(dur * 0.6)); } else drawFrame(style, r, sc, Math.floor(dur * 0.6), c);
      boards.push(await ctx.storeBuffer(cv.toBuffer("image/png"), { mime: "image/png", ext: "png", meta: { scene: s.id, motif: s.motif } })); }
    return { boards }; } });

registerNode({ type: "core.render_scenes", version: 1, label: "Render Scenes", category: "Timeline", description: "Renders each scene to an H.264 segment with per-scene content-hash caching (partial re-render).",
  inputs: [{ key: "timeline", type: "TIMELINE", required: true }, { key: "style", type: "STYLE", required: true }, { key: "gate", type: "APPROVAL", multiple: true }, { key: "stills", type: "IMAGE_LIST" }],
  outputs: [{ key: "segments", type: "SCENE_LIST" }], paramsSchema: z.object({ scale: z.number().min(0.25).max(1).default(1), crf: z.number().int().min(14).max(30).default(20), final: z.boolean().default(false) }), capabilities: caps(), heavy: true,
  fingerprint: () => "rs1",
  async execute(ctx, i, p) {
    const policy = (ctx.services as any).policy; const gates = (i.gate as any[] | undefined) ?? [];
    if (p.final && policy?.requireApprovals && gates.length < (policy.requiredGates ?? 3)) throw new Error(`final render requires ${policy.requiredGates ?? 3} approval gates; ${gates.length} connected (policy: no approval bypass)`);
    ensureFonts(); const tl = i.timeline as Timeline, style = i.style as StyleSpec, r = getRenderer(style.rendererKey); if (!r) throw new Error(`renderer ${style.rendererKey} not installed`);
    const W = Math.round(tl.width * p.scale), H = Math.round(tl.height * p.scale); const cacheDir = path.join(ctx.dataRoot, "cache", "segments"); fs.mkdirSync(cacheDir, { recursive: true });
    const segs: AssetRef[] = []; let framesDone = 0; const reuse: boolean[] = [];
    for (let si = 0; si < tl.scenes.length; si++) {
      const s = tl.scenes[si], dur = s.end - s.start;
      const scene = { index: si, count: tl.scenes.length, motif: s.motif, startFrame: 0, endFrame: dur, seed: s.seed, captions: s.captions.map(x => ({ startFrame: x.start, endFrame: x.end, text: x.text })) };
      const still = (i.stills as AssetRef[] | undefined)?.[si]; // AI image as background (captions still burned in); key only changes when a still is present
      const key = sha(stable({ rv: r.version, style, scene: { ...scene, index: undefined, count: undefined }, W, H, fps: tl.fps, crf: p.crf, ...(still ? { still: still.sha256 } : {}) }));
      const file = path.join(cacheDir, `${key}.mp4`);
      if (fs.existsSync(file) && fs.statSync(file).size > 1000) { reuse.push(true); ctx.log(`scene ${s.id}: segment cache hit`); }
      else {
        reuse.push(false); const tmpOut = `${file}.${process.pid}.tmp.mp4`; const enc = rawEncoder(tmpOut, W, H, tl.fps, p.crf, ctx.signal);
        const cv = createCanvas(W, H), c = cv.getContext("2d"); const t0 = Date.now(); const img = still ? await loadImage(fs.readFileSync(ctx.absPath(still))) : undefined;
        try { for (let f = 0; f < dur; f++) { if (ctx.signal.aborted) { enc.abort(); throw new Error("cancelled"); } c.save(); c.scale(W / 1080, H / 1920); if (img) { drawStill(c, img, f, dur, s.seed); drawCaption(c, style, scene, f); } else drawFrame(style, r, scene, f, c); c.restore(); await enc.write(Buffer.from(cv.data())); if (f % 15 === 0) ctx.progress((framesDone + f) / tl.totalFrames, `scene ${s.id} frame ${f}/${dur}`); }
          await enc.end(); } catch (e) { try { fs.unlinkSync(tmpOut); } catch {} throw e; }
        fs.renameSync(tmpOut, file); ctx.log(`scene ${s.id}: rendered ${dur} frames in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      }
      framesDone += dur;
      segs.push(await ctx.storeFile(file, { mime: "video/mp4", ext: "mp4", width: W, height: H, fps: tl.fps, durationMs: Math.round(dur / tl.fps * 1000), meta: { scene: s.id, frames: dur, reused: reuse[si] } }));
    }
    return { segments: segs }; } });

registerNode({ type: "core.assemble", version: 1, label: "Assemble Scenes", category: "Timeline", description: "Concatenates scene segments (stream copy, frame exact).",
  inputs: [{ key: "segments", type: "SCENE_LIST", required: true }], outputs: [{ key: "video", type: "VIDEO" }], paramsSchema: z.object({}), capabilities: caps(),
  async execute(ctx, i) {
    const segs = i.segments as AssetRef[]; const list = path.join(ctx.tmpDir(), "list.txt"); fs.writeFileSync(list, segs.map(s => `file '${ctx.absPath(s).replace(/'/g, "'\\''")}'`).join("\n"));
    const out = path.join(ctx.tmpDir(), "assembled.mp4"); const r = await run("ffmpeg", ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", out], { signal: ctx.signal });
    if (r.code !== 0) throw new Error("concat failed: " + r.stderr); const pr = await ffprobe(out); const v = pr.streams.find((s: any) => s.codec_type === "video");
    return { video: await ctx.storeFile(out, { mime: "video/mp4", ext: "mp4", width: v.width, height: v.height, fps: segs[0].fps, durationMs: Math.round(parseFloat(pr.format.duration) * 1000) }) }; } });

registerNode({ type: "core.ambient_bed", version: 1, label: "Ambient Bed (procedural)", category: "Audio", description: "Original procedurally synthesized ambient pad, exactly timeline-length, no external music.",
  inputs: [{ key: "timeline", type: "TIMELINE", required: true }], outputs: [{ key: "audio", type: "AUDIO" }], paramsSchema: z.object({ rootHz: z.number().min(55).max(440).default(110), volume: z.number().min(0).max(1).default(0.35) }), capabilities: caps(),
  async execute(ctx, i, p) {
    const tl = i.timeline as Timeline; const dur = tl.totalFrames / tl.fps; const out = path.join(ctx.tmpDir(), "bed.wav"); const f = p.rootHz;
    const src = [1, 1.5, 2, 2.997, 4.01].map((m, k) => `sine=f=${(f * m).toFixed(2)}:r=44100:d=${dur.toFixed(4)},volume=${(0.5 / (k + 1)).toFixed(3)},tremolo=f=${(0.15 + k * 0.07).toFixed(2)}:d=0.4`);
    const fc = src.map((s, k) => `${s}[a${k}]`).join(";") + `;${src.map((_, k) => `[a${k}]`).join("")}amix=inputs=${src.length}:normalize=0,lowpass=f=900,afade=t=in:d=1.2,afade=t=out:st=${(dur - 1.5).toFixed(3)}:d=1.5,volume=${p.volume},aformat=sample_fmts=s16:channel_layouts=stereo,atrim=0:${dur.toFixed(4)}`;
    const r = await run("ffmpeg", ["-y", "-v", "error", "-filter_complex", fc, "-ar", "44100", out].flatMap(x => x), { signal: ctx.signal });
    if (r.code !== 0) throw new Error("ambient synth failed: " + r.stderr.slice(-400));
    return { audio: await ctx.storeFile(out, { mime: "audio/wav", ext: "wav", durationMs: Math.round(dur * 1000), origin: "procedural", license: "project-owned (synthesized by StoryForge)" }) }; } });

registerNode({ type: "core.mux", version: 1, label: "Mux Audio + Video", category: "Audio", description: "Muxes AAC audio under the video; if no audio is connected, adds an intentionally silent AAC track.",
  inputs: [{ key: "video", type: "VIDEO", required: true }, { key: "audio", type: "AUDIO" }], outputs: [{ key: "video", type: "VIDEO" }], paramsSchema: z.object({ crf: z.number().default(20) }), capabilities: caps(),
  async execute(ctx, i) {
    const v = asset(i.video); const a = i.audio ? asset(i.audio) : null; const out = path.join(ctx.tmpDir(), "final.mp4"); const dur = (v.durationMs! / 1000).toFixed(4);
    const args = ["-y", "-v", "error", "-i", ctx.absPath(v), ...(a ? ["-i", ctx.absPath(a)] : ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo"]), "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-t", dur, "-movflags", "+faststart", out];
    const r = await run("ffmpeg", args, { signal: ctx.signal }); if (r.code !== 0) throw new Error("mux failed: " + r.stderr);
    const pr = await ffprobe(out); return { video: await ctx.storeFile(out, { mime: "video/mp4", ext: "mp4", width: v.width, height: v.height, fps: v.fps, durationMs: Math.round(parseFloat(pr.format.duration) * 1000), meta: { silentTrack: !a } }) }; } });

registerNode({ type: "core.media_qa", version: 1, label: "Media QA", category: "Review", description: "ffprobe + full decode + frame count + black/freeze/clipping checks + contact sheet. Automated; distinct from manual review.",
  inputs: [{ key: "video", type: "VIDEO", required: true }, { key: "timeline", type: "TIMELINE", required: true }], outputs: [{ key: "report", type: "QA_REPORT" }], paramsSchema: z.object({ expectWidth: z.number().default(1080), expectHeight: z.number().default(1920) }), capabilities: caps(),
  async execute(ctx, i, p) {
    const v = asset(i.video), tl = i.timeline as Timeline, f = ctx.absPath(v); const checks: any[] = []; const add = (name: string, status: "pass" | "warn" | "fail", detail: string) => checks.push({ name, status, detail });
    const pr = await ffprobe(f); const vs = pr.streams.find((s: any) => s.codec_type === "video"), as = pr.streams.find((s: any) => s.codec_type === "audio");
    add("video codec", vs?.codec_name === "h264" && vs.pix_fmt === "yuv420p" ? "pass" : "fail", `${vs?.codec_name}/${vs?.pix_fmt}`);
    add("dimensions", vs.width === p.expectWidth && vs.height === p.expectHeight ? "pass" : "fail", `${vs.width}x${vs.height} (expected ${p.expectWidth}x${p.expectHeight})`);
    const [n, d] = vs.r_frame_rate.split("/").map(Number); add("fps", Math.abs(n / d - tl.fps) < 0.01 ? "pass" : "fail", `${(n / d).toFixed(3)} (expected ${tl.fps})`);
    add("audio track", as?.codec_name === "aac" ? "pass" : "fail", as ? `${as.codec_name} ${as.sample_rate}Hz ${as.channels}ch` : "missing");
    const dur = parseFloat(pr.format.duration), want = tl.totalFrames / tl.fps; add("duration", Math.abs(dur - want) <= 1 / tl.fps + 0.03 ? "pass" : "fail", `container ${dur.toFixed(3)}s vs timeline ${want.toFixed(3)}s`);
    const cf = await run("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", f]); const frames = parseInt(cf.stdout.trim());
    add("frame count", frames === tl.totalFrames ? "pass" : "fail", `${frames} decoded vs ${tl.totalFrames} timeline`);
    const dec = await fullDecode(f); add("full decode", dec.ok ? "pass" : "fail", dec.ok ? "0 decode errors" : dec.errors);
    const bd = await run("ffmpeg", ["-v", "info", "-i", f, "-vf", "blackdetect=d=0.5:pix_th=0.05", "-an", "-f", "null", "-"]); const blacks = (bd.stderr.match(/black_start/g) ?? []).length; add("black frames", blacks ? "warn" : "pass", blacks ? `${blacks} black segment(s) >0.5s` : "none >0.5s");
    const fz = await run("ffmpeg", ["-v", "info", "-i", f, "-vf", "freezedetect=n=0.001:d=2", "-an", "-f", "null", "-"]); const frz = (fz.stderr.match(/freeze_start/g) ?? []).length; add("frozen frames", frz ? "warn" : "pass", frz ? `${frz} freeze segment(s) >2s (acceptable for intentionally static art)` : "none >2s");
    const vd = await run("ffmpeg", ["-v", "info", "-i", f, "-af", "volumedetect", "-vn", "-f", "null", "-"]); const mx = /max_volume: (-?[\d.]+) dB/.exec(vd.stderr); add("audio clipping", mx && parseFloat(mx[1]) < -0.1 ? "pass" : mx ? "fail" : "warn", mx ? `peak ${mx[1]} dB` : "no level");
    const sheet = path.join(ctx.tmpDir(), "sheet.png"); const step = Math.max(1, Math.floor(frames / 12));
    await run("ffmpeg", ["-y", "-v", "error", "-i", f, "-vf", `select='not(mod(n\\,${step}))',scale=216:384,tile=6x2`, "-frames:v", "1", sheet]);
    const contact = fs.existsSync(sheet) ? await ctx.storeFile(sheet, { mime: "image/png", ext: "png", meta: { kind: "contact-sheet" } }) : null;
    const status = checks.some(c => c.status === "fail") ? "fail" : checks.some(c => c.status === "warn") ? "pass_with_warnings" : "pass";
    return { report: { kind: "automated", status, checks, contactSheet: contact, video: { sha256: v.sha256 }, measured: { durationSec: dur, frames, bitrate: pr.format.bit_rate } } }; } });

registerNode({ type: "core.export_bundle", version: 1, label: "Export Bundle", category: "Output", description: "Writes MP4, SRT, cover PNG, QA report, contact sheet and manifest to exports/. Refuses a failed QA.",
  inputs: [{ key: "video", type: "VIDEO", required: true }, { key: "timeline", type: "TIMELINE", required: true }, { key: "qa", type: "QA_REPORT", required: true }, { key: "style", type: "STYLE" }, { key: "gate", type: "APPROVAL", multiple: true }],
  outputs: [{ key: "export", type: "EXPORT" }], paramsSchema: z.object({ name: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/).default("storyforge") }), capabilities: caps({ mutates: true, cacheable: false }),
  async execute(ctx, i, p) {
    const qa = i.qa as any; if (qa.status === "fail") throw new Error("QA failed; export refused: " + qa.checks.filter((c: any) => c.status === "fail").map((c: any) => `${c.name}: ${c.detail}`).join("; "));
    const policy = (ctx.services as any).policy; const gates = (i.gate as any[] | undefined) ?? [];
    if (policy?.requireApprovals && gates.length < (policy.requiredGatesExport ?? 1)) throw new Error("export requires final approval gate (policy)");
    const dir = path.join(ctx.dataRoot, "exports", p.name); fs.mkdirSync(dir, { recursive: true }); const v = asset(i.video), tl = i.timeline as Timeline;
    const mp4 = path.join(dir, `${p.name}.mp4`); fs.copyFileSync(ctx.absPath(v), mp4);
    fs.writeFileSync(path.join(dir, `${p.name}.srt`), toSrt(tl));
    const cover = path.join(dir, `${p.name}-cover.png`); await run("ffmpeg", ["-y", "-v", "error", "-i", mp4, "-vf", `select=eq(n\\,${Math.min(tl.totalFrames - 1, Math.round(tl.fps * 1.5))})`, "-frames:v", "1", cover]);
    if (qa.contactSheet) fs.copyFileSync(ctx.absPath(qa.contactSheet), path.join(dir, `${p.name}-contact-sheet.png`));
    fs.writeFileSync(path.join(dir, `${p.name}-qa.json`), JSON.stringify(qa, null, 2));
    const manifest = { name: p.name, createdAt: new Date().toISOString(), video: { file: `${p.name}.mp4`, sha256: v.sha256, width: v.width, height: v.height, fps: tl.fps, frames: tl.totalFrames }, captions: { file: `${p.name}.srt`, accuracy: tl.captionAccuracy }, cover: `${p.name}-cover.png`, qaStatus: qa.status, style: (i.style as any)?.id, styleVersion: (i.style as any)?.version, audio: { origin: "procedural or imported; see asset provenance", license: "project-owned unless imported" }, aiGenerated: true, approvals: gates };
    fs.writeFileSync(path.join(dir, `${p.name}-manifest.json`), JSON.stringify(manifest, null, 2));
    return { export: { kind: "export", dir: path.relative(ctx.dataRoot, dir), files: fs.readdirSync(dir), manifest, qaStatus: qa.status, mp4Sha256: v.sha256 } }; } });

// ---- approval nodes (persistent wait; bound to artifact hash) ----
function approvalNode(type: string, label: string, stage: string, inType: any) {
  registerNode({ type, version: 1, label, category: "Review", description: `Waits for owner approval of the current ${stage} artifact. Approval binds the artifact hash; any upstream change makes it stale.`, approval: true,
    inputs: [{ key: "in", type: inType, required: true }], outputs: [{ key: "pass", type: inType }, { key: "approval", type: "APPROVAL" }], paramsSchema: z.object({ stage: z.string().default(stage) }), capabilities: caps({ cacheable: false }),
    async execute(ctx, i) {
      const hash = sha(stable(i.in)); const a = ctx.approvals[ctx.nodeId];
      if (!a) return { __waiting: true, reason: `awaiting approval of ${stage}`, artifactHash: hash };
      if (a.artifactHash !== hash) return { __waiting: true, reason: `stale approval: artifact changed (approved ${a.artifactHash.slice(0, 8)}, current ${hash.slice(0, 8)})`, artifactHash: hash };
      if (a.decision === "reject") throw new Error(`${stage} rejected by owner`);
      return { pass: i.in, approval: { kind: "approval", stage, artifactHash: hash, nodeId: ctx.nodeId } }; } });
}
approvalNode("review.approve_script", "Approve Script", "script", "SCRIPT");
approvalNode("review.approve_look", "Approve Look", "look", "STORYBOARD");
approvalNode("review.approve_preview", "Approve Preview", "preview", "VIDEO");
approvalNode("review.approve_export", "Approve Export", "export", "VIDEO");
