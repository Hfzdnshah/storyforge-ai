import { retryScene } from "./retry.js";
import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { z } from "zod";
import { registerNode } from "../runtime/registry.js"; import { stable, sha } from "../runtime/executor.js";
import type { Capabilities, ExecContext, NodeDefinition } from "../runtime/types.js";
import { Script, type AssetRef } from "../schema/index.js"; import type { StyleSpec } from "../renderer/types.js";
import { ComfyClient, DEFAULT_COMFY_URL } from "./client.js"; import { applyMappings } from "./graph.js"; import { runComfyJob } from "./job.js";
import { FileJournal } from "./storage.js"; import { txt2imgGraph } from "./defaultGraph.js";

const caps: Capabilities = { cpu: false, gpu: true, network: false, paid: false, mutates: false, cacheable: true };
const VERSION = "ss1";

const Params = z.object({
  model: z.string().min(1).describe("checkpoint file name installed in your ComfyUI"),
  width: z.number().int().min(256).max(2048).default(576), height: z.number().int().min(256).max(2048).default(1024),
  steps: z.number().int().min(1).max(80).default(20), cfg: z.number().min(1).max(20).default(7),
  sampler: z.string().min(1).max(40).default("euler"), scheduler: z.string().min(1).max(40).default("normal"),
  negative: z.string().max(600).default("text, watermark, logo, blurry, deformed, extra limbs"),
  characterPrompt: z.string().max(600).default("").describe("same description reused for every scene to keep the character recognisable"),
  baseSeed: z.number().int().min(0).max(2 ** 31).default(0),
  timeoutSec: z.number().int().min(10).max(3600).default(600),
});

const hash32 = (s: string) => crypto.createHash("sha256").update(s).digest().readUInt32BE(0);
const isPlaceholder = (d: string) => /^heuristic placeholder/i.test(d.trim());

/** Prompt for one scene: style look + recurring character + what happens. Placeholder descriptions from the offline script fall back to narration. */
export function scenePrompt(style: Pick<StyleSpec, "name" | "description"> & { imagePrompt?: string }, scene: { visualDescription: string; narration: string }, character: string): string {
  const what = scene.visualDescription && !isPlaceholder(scene.visualDescription) ? scene.visualDescription : scene.narration;
  return [style.imagePrompt ?? `${style.name}, ${style.description}`, character.trim(), what.trim(), "vertical composition, no text"].filter(Boolean).join(", ");
}
/** Stable per scene id (not position), so reordering never regenerates; `variant` is what "Regenerate look" bumps. */
export const sceneSeed = (base: number, id: string, variant = 0) => (base + hash32(id) + variant * 104729) >>> 0;

function clientFor(ctx: ExecContext): ComfyClient {
  const s: any = ctx.services; if (s.comfy) return s.comfy as ComfyClient;
  return new ComfyClient({ baseUrl: s.comfyBaseUrl ?? process.env.COMFY_URL ?? DEFAULT_COMFY_URL, allowHosts: s.comfyPolicy?.allowHosts ?? process.env.COMFY_ALLOW_HOSTS?.split(",").map((x: string) => x.trim()).filter(Boolean) });
}

export const comfySceneStillsNode: NodeDefinition = {
  type: "comfy.scene_stills", version: 1, label: "ComfyUI Scene Images (local, free)", category: "Visual",
  description: "One AI image per scene from your local ComfyUI using a built-in core-nodes-only graph. Each image is cached by prompt+seed+settings, so editing or regenerating one scene only generates that scene. Fails clearly (never fakes images) if ComfyUI or the model is unavailable.",
  inputs: [{ key: "script", type: "SCRIPT", required: true }, { key: "style", type: "STYLE", required: true }],
  outputs: [{ key: "images", type: "IMAGE_LIST" }], paramsSchema: Params, capabilities: caps, heavy: true,
  fingerprint: () => VERSION,
  async execute(ctx, i, p) {
    const script = Script.parse(i.script); const style = i.style as StyleSpec & { imagePrompt?: string };
    const scenes = [...script.scenes].sort((a, b) => a.order - b.order);
    const client = clientFor(ctx); const probe = await client.probe();
    const { graph, mappings } = txt2imgGraph({ checkpoint: p.model, width: p.width, height: p.height, steps: p.steps, cfg: p.cfg, sampler: p.sampler, scheduler: p.scheduler });
    const cacheDir = path.join(ctx.dataRoot, "cache", "comfy-stills"); fs.mkdirSync(cacheDir, { recursive: true });
    const journal = new FileJournal(path.join(ctx.dataRoot, "comfy", "jobs")); const out: AssetRef[] = []; let fresh = 0;
    for (let k = 0; k < scenes.length; k++) {
      const s = scenes[k]; const prompt = scenePrompt(style, s, p.characterPrompt); const seed = sceneSeed(p.baseSeed, s.id, s.variant ?? 0);
      const key = sha(stable({ v: VERSION, model: p.model, w: p.width, h: p.height, steps: p.steps, cfg: p.cfg, sampler: p.sampler, scheduler: p.scheduler, negative: p.negative, prompt, seed }));
      const file = path.join(cacheDir, `${key}.png`); let reused = true;
      if (!(fs.existsSync(file) && fs.statSync(file).size > 100)) {
        reused = false; fresh++; ctx.log(`scene ${s.id}: generating image (seed ${seed})`);
        const patched = applyMappings(graph, mappings, { prompt, negative: p.negative, seed, width: p.width, height: p.height, model: p.model });
        const res = await retryScene(s.id, attempt => runComfyJob(client, patched, { journal, key: `${ctx.runId}:${ctx.nodeId}:${s.id}:a${attempt}`, outputNodeIds: mappings.outputNodeIds, signal: ctx.signal, probe, timeoutMs: p.timeoutSec * 1000, log: m => ctx.log(m), onProgress: pr => ctx.progress((k + pr.fraction) / scenes.length, `scene ${k + 1}/${scenes.length} step ${pr.value}/${pr.max}`) }), { signal: ctx.signal, log: m => ctx.log(m) });
        if (!res.files.length) throw new Error(`scene ${s.id}: ComfyUI returned no image`);
        const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, res.files[0].bytes); fs.renameSync(tmp, file);
      } else ctx.log(`scene ${s.id}: image cache hit`);
      out.push(await ctx.storeBuffer(fs.readFileSync(file), { mime: "image/png", ext: "png", origin: "comfyui", license: "generated locally with your ComfyUI and model; check the model's licence before commercial use", meta: { scene: s.id, seed, reused, model: p.model } }));
      ctx.progress((k + 1) / scenes.length);
    }
    ctx.log(`${fresh} generated, ${scenes.length - fresh} reused`); return { images: out };
  },
};
registerNode(comfySceneStillsNode);
