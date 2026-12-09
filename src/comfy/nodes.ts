import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { z } from "zod";
import { registerNode } from "../runtime/registry.js";
import type { Capabilities, ExecContext, NodeDefinition } from "../runtime/types.js";
import type { AssetRef } from "../schema/index.js";
import type { Timeline } from "../nodes/timeline.js";
import { ComfyClient, DEFAULT_COMFY_URL, type ProbeResult } from "./client.js";
import { ComfyError } from "./errors.js";
import { applyMappings, type ApiGraph } from "./graph.js";
import { runComfyJob } from "./job.js";
import { FileJournal, loadStoredGraph, type JobJournal } from "./storage.js";
import { MAX_STILLS, renderKenBurns } from "./animation.js";

const caps = (o: Partial<Capabilities> = {}): Capabilities => ({ cpu: true, gpu: false, network: false, paid: false, mutates: false, cacheable: true, ...o });

/** Host-owned configuration injected through ctx.services (never read from graph JSON). */
export interface ComfyServices { comfy?: ComfyClient; comfyPolicy?: { allowNodeTypes?: string[]; allowHosts?: string[] }; comfyJournal?: JobJournal }

// ---- fingerprint cache: server version + model option hash, learned from probes ----
const NONCE = crypto.randomBytes(6).toString("hex");
const fp = new Map<string, string>();
const normUrl = (u: string) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/+$/, ""); } catch { return u; } };
export function recordComfyFingerprint(p: Pick<ProbeResult, "baseUrl" | "fingerprint">) { fp.set(normUrl(p.baseUrl), p.fingerprint); }
/** Call before a run so cache keys reflect the live server/model set. */
export async function primeComfyFingerprint(client: ComfyClient) { const p = await client.probe(); recordComfyFingerprint(p); return p.fingerprint; }
export const resetComfyFingerprints = () => fp.clear();

const Ref = z.object({ nodeId: z.string().min(1), field: z.string().min(1) }).strict();
const Mappings = z.object({ prompt: Ref.optional(), negative: Ref.optional(), seed: Ref.optional(), width: Ref.optional(), height: Ref.optional(), model: Ref.optional(), image: Ref.optional(), outputNodeIds: z.array(z.string().min(1)).min(1).max(20) }).strict();
const ComfyParams = z.object({
  baseUrl: z.string().optional(),
  apiGraph: z.record(z.any()).optional(), apiGraphRef: z.string().regex(/^comfy\/graphs\/[a-f0-9]{64}\.json$/).optional(),
  mappings: Mappings,
  prompt: z.string().optional(), negative: z.string().optional(), seed: z.number().int().min(-1).max(2 ** 53 - 1).optional(),
  width: z.number().int().min(64).max(8192).optional(), height: z.number().int().min(64).max(8192).optional(), model: z.string().optional(),
  timeoutSec: z.number().int().min(10).max(7200).default(1800), pollMs: z.number().int().min(20).max(10000).optional(),
}).refine(p => Boolean(p.apiGraph) !== Boolean(p.apiGraphRef), "provide exactly one of apiGraph or apiGraphRef");

const resolveBase = (p: { baseUrl?: string }) => p.baseUrl ?? process.env.COMFY_URL ?? DEFAULT_COMFY_URL;
function journalFor(ctx: ExecContext): JobJournal { return (ctx.services as ComfyServices).comfyJournal ?? new FileJournal(path.join(ctx.dataRoot, "comfy", "jobs")); }
function clientFor(ctx: ExecContext, p: { baseUrl?: string }): ComfyClient {
  const s = ctx.services as ComfyServices; if (s.comfy) return s.comfy;
  return new ComfyClient({ baseUrl: resolveBase(p), allowHosts: s.comfyPolicy?.allowHosts ?? (process.env.COMFY_ALLOW_HOSTS?.split(",").map(x => x.trim()).filter(Boolean)) });
}

export const comfyWorkflowNode: NodeDefinition = {
  type: "comfy.workflow", version: 1, label: "ComfyUI Workflow", category: "Visual",
  description: "Runs an imported ComfyUI API-format prompt on the local ComfyUI server with explicit field mappings. Fails (never fakes output) if ComfyUI is unreachable, nodes/models are missing, or the graph uses unallowlisted custom/paid nodes.",
  inputs: [{ key: "prompt", type: "STRING" }, { key: "negative", type: "STRING" }, { key: "seed", type: "NUMBER" }, { key: "image", type: "IMAGE" }],
  outputs: [{ key: "images", type: "IMAGE_LIST" }, { key: "jobId", type: "STRING" }, { key: "seed", type: "NUMBER" }],
  paramsSchema: ComfyParams, capabilities: caps({ cpu: false, gpu: true, network: false, cacheable: true }), heavy: true,
  fingerprint: p => `comfy:${fp.get(normUrl(resolveBase(p))) ?? `unprobed-${NONCE}`}`,
  async execute(ctx, inputs, p) {
    const graph: ApiGraph = p.apiGraph ?? loadStoredGraph(ctx.dataRoot, p.apiGraphRef);
    const seedIn = typeof inputs.seed === "number" ? inputs.seed : p.seed;
    const seed = seedIn === -1 ? ctx.seed : seedIn; // -1 resolved once per run by the executor
    const client = clientFor(ctx, p);
    let probe: ProbeResult;
    try { probe = await client.probe(); } catch (e) { if (e instanceof ComfyError) throw e; throw e; }
    recordComfyFingerprint(probe);
    let imageName: string | undefined;
    if (inputs.image) {
      const a = inputs.image as AssetRef; const up = await client.uploadImage(fs.readFileSync(ctx.absPath(a)), `sf_${a.sha256.slice(0, 16)}.${a.mime === "image/jpeg" ? "jpg" : "png"}`, { overwrite: true });
      imageName = up.subfolder ? `${up.subfolder}/${up.name}` : up.name;
    }
    const patched = applyMappings(graph, p.mappings, { prompt: (inputs.prompt as string | undefined) ?? p.prompt, negative: (inputs.negative as string | undefined) ?? p.negative, seed, width: p.width, height: p.height, model: p.model, image: imageName });
    const key = `${ctx.runId}:${ctx.nodeId}`; let jobId = "";
    const res = await runComfyJob(client, patched, {
      journal: journalFor(ctx), key, outputNodeIds: p.mappings.outputNodeIds, signal: ctx.signal, probe, policy: { allowNodeTypes: (ctx.services as ComfyServices).comfyPolicy?.allowNodeTypes },
      pollMs: p.pollMs, timeoutMs: p.timeoutSec * 1000, log: m => ctx.log(m), onJobId: id => { jobId = id; ctx.log(`externalJobId=${id}`); },
      onProgress: pr => ctx.progress(pr.fraction, `step ${pr.value}/${pr.max}`),
    });
    const images: AssetRef[] = [];
    for (const f of res.files) images.push(await ctx.storeBuffer(f.bytes, { mime: f.mime, ext: f.mime === "image/jpeg" ? "jpg" : f.mime === "image/webp" ? "webp" : "png", origin: "comfyui", license: "generated locally with user's ComfyUI/model (check model license)", meta: { promptId: res.promptId, outputNode: f.nodeId, filename: f.filename, comfyVersion: probe.version, reconciled: res.reconciled } }).then(a => ({ ...a, width: f.width, height: f.height })));
    return { images, jobId: jobId || res.promptId, seed: seed ?? -1 };
  },
};

// ---- CPU fallback: stills -> video ----
const AnimParams = z.object({
  width: z.number().int().min(64).max(4096).default(1080), height: z.number().int().min(64).max(4096).default(1920), fps: z.number().int().min(10).max(60).default(30),
  secondsPerImage: z.number().min(0.4).max(30).default(3), crossfadeSeconds: z.number().min(0).max(3).default(0.5),
  zoom: z.number().min(1).max(2).default(1.15), pan: z.boolean().default(true), seed: z.number().int().default(0), crf: z.number().int().min(14).max(30).default(20),
});
const pickSeed = (n: number) => ((n % 4) + 4) % 4;
export const imageSequenceAnimationNode: NodeDefinition = {
  type: "visual.image_sequence_animation", version: 1, label: "Image Sequence Animation (CPU)", category: "Visual",
  description: "Ken-Burns pan/zoom with crossfades over supplied stills using ffmpeg only; no GPU or ComfyUI needed. Silent H.264 video of exactly images x secondsPerImage.",
  inputs: [{ key: "images", type: "IMAGE_LIST", required: true }], outputs: [{ key: "video", type: "VIDEO" }],
  paramsSchema: AnimParams, capabilities: caps(), heavy: true,
  async execute(ctx, i, p) {
    const imgs = i.images as AssetRef[]; if (!Array.isArray(imgs) || !imgs.length) throw new Error("no images supplied");
    if (imgs.length > MAX_STILLS) throw new Error(`at most ${MAX_STILLS} images per node`);
    const slot = Math.round(p.secondsPerImage * p.fps); const out = path.join(ctx.tmpDir(), "anim.mp4");
    const r = await renderKenBurns({ files: imgs.map(a => ctx.absPath(a)), slotFrames: imgs.map(() => slot), crossfadeFrames: Math.round(p.crossfadeSeconds * p.fps), width: p.width, height: p.height, fps: p.fps, zoom: p.zoom, pan: p.pan, seed: pickSeed(p.seed), crf: p.crf, out, signal: ctx.signal });
    return { video: await ctx.storeFile(out, { mime: "video/mp4", ext: "mp4", width: r.width, height: r.height, fps: p.fps, durationMs: Math.round(r.frames / p.fps * 1000), meta: { frames: r.frames, stills: imgs.length, crossfadeFrames: r.crossfade, silent: true } }) };
  },
};

// ---- adapter: ComfyUI stills as scene visuals ----
const StillsParams = z.object({ crossfadeSeconds: z.number().min(0).max(2).default(0.4), zoom: z.number().min(1).max(2).default(1.12), pan: z.boolean().default(true), crf: z.number().int().min(14).max(30).default(20), onShortage: z.enum(["error", "repeat"]).default("error") });
/** distribute M images over S scenes, preserving order */
export function assignStills(sceneCount: number, imageCount: number, onShortage: "error" | "repeat"): number[][] {
  if (imageCount < 1) throw new Error("no images supplied");
  if (imageCount < sceneCount && onShortage === "error") throw new Error(`${imageCount} image(s) for ${sceneCount} scenes; supply more or set onShortage:"repeat"`);
  return Array.from({ length: sceneCount }, (_, s) => {
    if (imageCount < sceneCount) return [s % imageCount];
    const a = Math.floor(s * imageCount / sceneCount), b = Math.floor((s + 1) * imageCount / sceneCount); return Array.from({ length: b - a }, (_, k) => a + k);
  });
}
export const stillsToSceneAssetsNode: NodeDefinition = {
  type: "visual.stills_to_scene_assets", version: 1, label: "Stills to Scene Segments", category: "Visual",
  description: "Adapter: turns supplied stills (e.g. ComfyUI images) into one frame-exact H.264 segment per timeline scene (Ken-Burns + crossfade). Output SCENE_LIST plugs into Assemble Scenes in place of Render Scenes. Captions are not burned in (export the SRT).",
  inputs: [{ key: "timeline", type: "TIMELINE", required: true }, { key: "images", type: "IMAGE_LIST", required: true }], outputs: [{ key: "segments", type: "SCENE_LIST" }],
  paramsSchema: StillsParams, capabilities: caps(), heavy: true,
  async execute(ctx, i, p) {
    const tl = i.timeline as Timeline; const imgs = i.images as AssetRef[]; const plan = assignStills(tl.scenes.length, imgs.length, p.onShortage);
    const segs: AssetRef[] = [];
    for (let si = 0; si < tl.scenes.length; si++) {
      const s = tl.scenes[si], dur = s.end - s.start, ids = plan[si]; if (dur < ids.length * 4) throw new Error(`scene ${s.id}: ${dur} frames too short for ${ids.length} stills`);
      const base = Math.floor(dur / ids.length); const slots = ids.map((_, k) => k === ids.length - 1 ? dur - base * (ids.length - 1) : base);
      const out = path.join(ctx.tmpDir(), `seg-${si}.mp4`);
      const r = await renderKenBurns({ files: ids.map(k => ctx.absPath(imgs[k])), slotFrames: slots, crossfadeFrames: Math.round(p.crossfadeSeconds * tl.fps), width: tl.width, height: tl.height, fps: tl.fps, zoom: p.zoom, pan: p.pan, seed: pickSeed(si), crf: p.crf, out, signal: ctx.signal });
      segs.push(await ctx.storeFile(out, { mime: "video/mp4", ext: "mp4", width: r.width, height: r.height, fps: tl.fps, durationMs: Math.round(dur / tl.fps * 1000), meta: { scene: s.id, frames: dur, stills: ids.length, origin: "stills" } }));
      ctx.progress((si + 1) / tl.scenes.length);
    }
    return { segments: segs };
  },
};

registerNode(comfyWorkflowNode); registerNode(imageSequenceAnimationNode); registerNode(stillsToSceneAssetsNode);
