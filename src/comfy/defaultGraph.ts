import type { ApiGraph, Mappings } from "./graph.js";

export interface Txt2ImgOptions { checkpoint: string; width: number; height: number; steps: number; cfg: number; sampler: string; scheduler: string }
/**
 * Built-in text-to-image graph using ONLY core ComfyUI nodes (no custom nodes, no paid API nodes), so it runs free on any local
 * install that has one checkpoint. Node ids are fixed so the mappings below stay valid.
 */
export function txt2imgGraph(o: Txt2ImgOptions): { graph: ApiGraph; mappings: Mappings } {
  const graph: ApiGraph = {
    "3": { class_type: "KSampler", inputs: { seed: 0, steps: o.steps, cfg: o.cfg, sampler_name: o.sampler, scheduler: o.scheduler, denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
    "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: o.checkpoint } },
    "5": { class_type: "EmptyLatentImage", inputs: { width: o.width, height: o.height, batch_size: 1 } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: "", clip: ["4", 1] } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: "", clip: ["4", 1] } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
    "9": { class_type: "SaveImage", inputs: { filename_prefix: "storyforge", images: ["8", 0] } },
  };
  const mappings: Mappings = { prompt: { nodeId: "6", field: "text" }, negative: { nodeId: "7", field: "text" }, seed: { nodeId: "3", field: "seed" }, width: { nodeId: "5", field: "width" }, height: { nodeId: "5", field: "height" }, model: { nodeId: "4", field: "ckpt_name" }, outputNodeIds: ["9"] };
  return { graph, mappings };
}
