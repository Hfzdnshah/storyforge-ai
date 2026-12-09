import crypto from "node:crypto";
import { z } from "zod";
import { Script, type Workflow } from "../schema/index.js";

export const CreatorBrief = z.object({
  title: z.string().min(1).max(120),
  idea: z.string().min(1).max(2000),
  language: z.enum(["en", "ms"]).default("en"),
  durationSeconds: z.union([z.literal(15), z.literal(30), z.literal(60)]),
  styleId: z.string().min(1).max(40),
  script: Script.optional(),
  /** Scene visuals: procedural (default, CPU only) or local ComfyUI images. */
  /** Optional local voice-over (espeak-ng or piper, already installed; never downloaded). Omit for the silent ambient-bed video. */
  voice: z.object({ engine: z.enum(["espeak-ng", "piper", "import"]).default("espeak-ng"), /** engine "import": path (under the data dir) returned by POST /api/voice/upload */ file: z.string().max(500).regex(/^voice\/[A-Za-z0-9_.-]+$/).optional(), /** engine "import": recording length from the upload; the video is stretched/shrunk to fit it (scenes share the time by word count) */ durationSec: z.number().min(1).max(600).optional(), voice: z.string().regex(/^[A-Za-z0-9+_-]{1,40}$/).optional(), wpm: z.number().min(80).max(300).optional(), model: z.string().max(500).optional() }).refine(v => v.engine !== "import" || !!v.file, { message: "voice.file is required when engine is import" }).optional(),
  visuals: z.object({ engine: z.enum(["procedural", "comfyui"]).default("procedural"), model: z.string().max(200).optional(), characterPrompt: z.string().max(600).optional() }).optional(),
});
export type CreatorBrief = z.infer<typeof CreatorBrief>;

export interface CreatorOptions {
  /** workflow id to use (default: generated) */
  id?: string;
  /** preview scale (default 0.5) */
  previewScale?: number;
  /** final render scale (default 1 = 1080x1920). <1 is a labelled draft; Media QA expectations scale with it. */
  finalScale?: number;
  /** opening cut length seconds (default 8, 2..15) */
  openingSeconds?: number;
  fps?: number;
  /** how the script was produced when supplied by the host, e.g. "ollama:llama3.2" */
  scriptSource?: string;
}
export interface CreatorMeta { template: "creator.faceless-cpu@1"; heuristic: boolean; scriptSource: "claude-json" | "heuristic-offline" | (string & {}); visuals?: "procedural" | "comfyui"; voice?: "espeak-ng" | "piper" | "import"; title: string; idea: string; language: "en" | "ms"; durationSeconds: number; styleId: string; finalScale: number }
export type CreatorWorkflow = Workflow & { meta: CreatorMeta };

const FPS = 30;
const MOTIFS = ["run", "discover", "dilemma", "choice", "resolve"];
const FILLER = {
  en: ["Here is why it matters.", "Then everything shifts.", "The hard choice.", "Remember this."],
  ms: ["Inilah sebab ia penting.", "Kemudian semuanya berubah.", "Pilihan yang sukar.", "Ingat perkara ini."],
};

/** Clearly-labelled offline fallback: NOT authored by an LLM. Claude-authored Script JSON import is the preferred path. */
export function heuristicScript(brief: Pick<CreatorBrief, "title" | "idea" | "language" | "durationSeconds">, fps = FPS): Script {
  const total = brief.durationSeconds * fps; const n = 5; const base = Math.floor(total / n);
  const idea = brief.idea.replace(/\s+/g, " ").trim(); const words = idea.split(" ");
  const first = words.length > 14 ? words.slice(0, 14).join(" ") + "..." : idea;
  const lines = [first, ...FILLER[brief.language]];
  const scenes = lines.map((text, i) => ({
    id: `s${i + 1}`, order: i, narration: text, captionText: text, motif: MOTIFS[i],
    visualDescription: `heuristic placeholder (${MOTIFS[i]}), procedural vector scene`,
    targetFrames: i === n - 1 ? total - base * (n - 1) : base,
  }));
  return Script.parse({ projectId: "creator", revision: 1, title: `${brief.title} (heuristic draft)`, language: brief.language, hooks: [first], selectedHook: 0, scenes, totalFrames: total });
}

const MIN_SCENE_FRAMES = 15;
/** Retimes scenes so the video is `seconds` long, sharing time by narration word count (min 0.5 s per scene). Scene content is unchanged. */
export function fitScriptToSeconds(script: Script, seconds: number, fps = FPS): Script {
  const total = Math.max(script.scenes.length * MIN_SCENE_FRAMES, Math.round(seconds * fps)); const w = script.scenes.map(s => Math.max(1, s.narration.split(/\s+/).filter(Boolean).length)); const sw = w.reduce((a, b) => a + b, 0);
  const free = total - script.scenes.length * MIN_SCENE_FRAMES; const raw = w.map(x => (x / sw) * free); const fr = raw.map(x => Math.floor(x)); let rest = free - fr.reduce((a, b) => a + b, 0);
  raw.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (rest > 0) { fr[i]++; rest--; } });
  return Script.parse({ ...script, totalFrames: total, scenes: script.scenes.map((s, i) => ({ ...s, targetFrames: MIN_SCENE_FRAMES + fr[i] })) });
}
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "storyforge";

export const CREATOR_GATE_EDGES = {
  finalRender: ["approve_script", "approve_look", "approve_preview"],
  previewRender: ["approve_script", "approve_look"],
  export: ["approve_script", "approve_look", "approve_preview", "approve_export"],
} as const;

/** Compiles a brief into the native, editable template A graph (CPU-only, NODE_STUDIO.md section 5). */
export function compileCreatorWorkflow(rawBrief: unknown, opts: CreatorOptions = {}): CreatorWorkflow {
  const brief = CreatorBrief.parse(rawBrief);
  const fps = opts.fps ?? FPS; const previewScale = opts.previewScale ?? 0.5; const finalScale = opts.finalScale ?? 1;
  const heuristic = !brief.script;
  const ai = brief.visuals?.engine === "comfyui";
  if (ai && !brief.visuals?.model?.trim()) throw new Error("choose a ComfyUI model for AI visuals");
  let script = brief.script ?? heuristicScript(brief, fps);
  if (brief.voice?.engine === "import" && brief.voice.durationSec) script = fitScriptToSeconds(script, brief.voice.durationSec + 0.5, fps);
  const sum = script.scenes.reduce((a, s) => a + s.targetFrames, 0);
  if (sum !== script.totalFrames) throw new Error(`script totalFrames ${script.totalFrames} != sum of scene frames ${sum}`);
  const id = opts.id ?? `wf_${crypto.randomBytes(5).toString("hex")}`;
  const col = (c: number) => c * 270;
  type P = Record<string, unknown>;
  const nodes: Workflow["nodes"] = []; const edges: Workflow["edges"] = []; let ei = 0;
  const N = (nid: string, type: string, params: P, c: number, r: number, label?: string) => nodes.push({ id: nid, type, version: 1, params, position: { x: col(c), y: r * 150 }, ...(label ? { label } : {}) });
  const E = (f: string, fp: string, t: string, tp: string) => edges.push({ id: `e${++ei}`, from: { nodeId: f, port: fp }, to: { nodeId: t, port: tp } });
  const vo = brief.voice; const imp = vo?.engine === "import"; const voiceParams: P = vo?.engine === "import" ? { file: vo.file! } : vo ? { engine: vo.engine, ...(vo.engine === "espeak-ng" ? { voice: vo.voice ?? brief.language } : vo.voice ? { voice: vo.voice } : {}), ...(vo.wpm ? { wpm: vo.wpm } : {}), ...(vo.model ? { model: vo.model } : {}) } : {};
  const W = Math.round(1080 * finalScale), H = Math.round(1920 * finalScale);

  N("script", "core.script_inline", { script, heuristic }, 0, 0, heuristic ? "Script (heuristic offline draft)" : opts.scriptSource?.startsWith("ollama:") ? `Script (local AI: ${opts.scriptSource.slice(7)})` : "Script (Claude JSON)");
  N("approve_script", "review.approve_script", { stage: "script" }, 1, 0);
  N("style", "core.style_preset", { styleId: brief.styleId }, 1, 1);
  if (ai) N("scene_stills", "comfy.scene_stills", { model: brief.visuals!.model!.trim(), ...(brief.visuals!.characterPrompt?.trim() ? { characterPrompt: brief.visuals!.characterPrompt.trim() } : {}) }, 2, 2, "AI scene images (ComfyUI)");
  N("timeline", "core.scene_timeline", { fps, width: 1080, height: 1920 }, 2, 0);
  N("storyboard", "core.storyboard", {}, 3, 1);
  N("approve_look", "review.approve_look", { stage: "look" }, 4, 1);
  N("opening", "core.timeline_opening", { seconds: opts.openingSeconds ?? 8 }, 3, 0, "Opening cut");
  N("preview_render", "core.render_scenes", { scale: previewScale, final: false }, 5, 0, "Render preview");
  N("preview_assemble", "core.assemble", {}, 6, 0);
  N("preview_bed", "core.ambient_bed", {}, 6, 1);
  N("preview_mux", "core.mux", {}, 7, 0);
  if (vo) {
    N("preview_voice", imp ? "voice.import" : "voice.tts_local", voiceParams, 4, 2, "Voice-over (preview)"); if (!imp) N("preview_align", "voice.align_captions", {}, 5, 2); N("preview_mixv", "voice.mix", {}, 6, 2, "Mix voice + bed (preview)");
    N("final_voice", imp ? "voice.import" : "voice.tts_local", voiceParams, 9, 2, "Voice-over (final)"); N("final_align", "voice.align_captions", {}, 10, 2); N("final_mixv", "voice.mix", {}, 10, 3, "Mix voice + bed (final)");
  }
  N("approve_preview", "review.approve_preview", { stage: "preview" }, 8, 0);
  N("final_render", "core.render_scenes", { scale: finalScale, final: true }, 9, 0, "Render final");
  N("final_assemble", "core.assemble", {}, 10, 0);
  N("final_bed", "core.ambient_bed", {}, 10, 1);
  N("final_mux", "core.mux", {}, 11, 0);
  N("qa", "core.media_qa", { expectWidth: W, expectHeight: H }, 12, 1);
  N("approve_export", "review.approve_export", { stage: "export" }, 13, 0);
  N("export", "core.export_bundle", { name: `${slug(brief.title)}-${id.slice(-6).replace(/[^A-Za-z0-9]/g, "x")}` }, 14, 0);

  E("script", "script", "approve_script", "in");
  E("approve_script", "pass", "timeline", "script"); E("style", "style", "timeline", "style");
  E("timeline", "timeline", "storyboard", "timeline"); E("style", "style", "storyboard", "style");
  E("storyboard", "boards", "approve_look", "in");
  if (ai) { E("approve_script", "pass", "scene_stills", "script"); E("style", "style", "scene_stills", "style"); for (const t of ["storyboard", "preview_render", "final_render"]) E("scene_stills", "images", t, "stills"); }
  // preview branch: opening only, held behind script + look approvals
  E("timeline", "timeline", "opening", "timeline");
  const pvTl = vo && !imp ? "preview_align" : "opening", fnTl = vo ? "final_align" : "timeline";
  // imported recordings span the whole video, so the 8 s preview keeps estimated captions (only the final branch aligns to the measured speech)
  if (vo && !imp) { E("opening", "timeline", "preview_voice", "timeline"); E("opening", "timeline", "preview_align", "timeline"); E("preview_voice", "voice", "preview_align", "voice"); }
  E(pvTl, "timeline", "preview_render", "timeline"); E("style", "style", "preview_render", "style");
  for (const a of CREATOR_GATE_EDGES.previewRender) E(a, "approval", "preview_render", "gate");
  E("preview_render", "segments", "preview_assemble", "segments");
  E("opening", "timeline", "preview_bed", "timeline");
  E("preview_assemble", "video", "preview_mux", "video");
  if (vo) { E("opening", "timeline", "preview_mixv", "timeline"); E("preview_voice", "voice", "preview_mixv", "voice"); E("preview_bed", "audio", "preview_mixv", "bed"); E("preview_mixv", "audio", "preview_mux", "audio"); }
  else E("preview_bed", "audio", "preview_mux", "audio");
  E("preview_mux", "video", "approve_preview", "in");
  // full branch: cannot run without all three approvals
  if (vo) { if (!imp) E("timeline", "timeline", "final_voice", "timeline"); E("timeline", "timeline", "final_align", "timeline"); E("final_voice", "voice", "final_align", "voice"); }
  E(fnTl, "timeline", "final_render", "timeline"); E("style", "style", "final_render", "style");
  for (const a of CREATOR_GATE_EDGES.finalRender) E(a, "approval", "final_render", "gate");
  E("final_render", "segments", "final_assemble", "segments");
  E("timeline", "timeline", "final_bed", "timeline");
  E("final_assemble", "video", "final_mux", "video");
  if (vo) { E("timeline", "timeline", "final_mixv", "timeline"); E("final_voice", "voice", "final_mixv", "voice"); E("final_bed", "audio", "final_mixv", "bed"); E("final_mixv", "audio", "final_mux", "audio"); }
  else E("final_bed", "audio", "final_mux", "audio");
  E("final_mux", "video", "qa", "video"); E("timeline", "timeline", "qa", "timeline");
  E("final_mux", "video", "approve_export", "in");
  E("final_mux", "video", "export", "video"); E(fnTl, "timeline", "export", "timeline"); E("qa", "report", "export", "qa"); E("style", "style", "export", "style");
  for (const a of CREATOR_GATE_EDGES.export) E(a, "approval", "export", "gate");

  const meta: CreatorMeta = { template: "creator.faceless-cpu@1", heuristic, scriptSource: heuristic ? "heuristic-offline" : opts.scriptSource ?? "claude-json", ...(ai ? { visuals: "comfyui" as const } : {}), ...(vo ? { voice: vo.engine } : {}), title: brief.title, idea: brief.idea, language: brief.language, durationSeconds: Math.round(script.totalFrames / fps), styleId: brief.styleId, finalScale };
  return { schemaVersion: 1, id, revision: 1, name: brief.title, nodes, edges, outputs: [{ nodeId: "export", port: "export" }], meta } as CreatorWorkflow;
}
