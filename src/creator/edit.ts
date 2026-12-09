import { z } from "zod";
import { Script, type Workflow } from "../schema/index.js";

/** Frame limits per scene at the template's 30 fps: 0.5 s .. 60 s. */
export const MIN_SCENE_FRAMES = 15, MAX_SCENE_FRAMES = 1800;
const Text = z.string().trim().min(1).max(600);
export const SceneOp = z.discriminatedUnion("op", [
  z.object({ op: z.literal("update"), id: z.string(), narration: Text.optional(), captionText: Text.optional(), visualDescription: z.string().trim().min(1).max(600).optional(), motif: z.string().max(40).optional() }).strict(),
  z.object({ op: z.literal("trim"), id: z.string(), targetFrames: z.number().int().min(MIN_SCENE_FRAMES).max(MAX_SCENE_FRAMES) }).strict(),
  z.object({ op: z.literal("reorder"), ids: z.array(z.string()).min(1) }).strict(),
  /** variant omitted = next look; given = set exactly (used by undo). */
  z.object({ op: z.literal("regenerate"), id: z.string(), variant: z.number().int().min(0).max(999).optional() }).strict(),
  z.object({ op: z.literal("delete"), id: z.string() }).strict(),
  z.object({ op: z.literal("audio"), volume: z.number().min(0).max(1) }).strict(),
]);
export type SceneOp = z.infer<typeof SceneOp>;
export const SceneEdit = z.object({ expectedRevision: z.number().int().min(1), ops: z.array(SceneOp).min(1).max(50) }).strict();

export class SceneEditError extends Error { constructor(public code: "NO_SCRIPT_NODE" | "UNKNOWN_SCENE" | "BAD_REORDER" | "LAST_SCENE", message: string) { super(message); } }

/**
 * Applies scene edits to the creator graph's script node and (for "audio") the ambient bed nodes. Pure: returns a new workflow
 * with the same id/revision; only node params change, so the graph shape and every other node stay untouched. The caller bumps
 * the revision, which is what makes existing approvals stale.
 */
export function applySceneOps(wf: Workflow, ops: SceneOp[]): Workflow {
  const node = wf.nodes.find(n => n.id === "script" && n.type === "core.script_inline");
  if (!node) throw new SceneEditError("NO_SCRIPT_NODE", "this graph has no Creator script node (it was replaced in Node Studio); edit the script there");
  let script = Script.parse((node.params as any).script); let scenes = [...script.scenes].sort((a, b) => a.order - b.order);
  const find = (id: string) => { const i = scenes.findIndex(s => s.id === id); if (i < 0) throw new SceneEditError("UNKNOWN_SCENE", `no scene "${id}"`); return i; };
  let volume: number | undefined;
  for (const op of ops) {
    if (op.op === "update") { const i = find(op.id); const { op: _o, id: _i, ...f } = op; scenes[i] = { ...scenes[i], ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) }; }
    else if (op.op === "trim") { const i = find(op.id); scenes[i] = { ...scenes[i], targetFrames: op.targetFrames }; }
    else if (op.op === "regenerate") { const i = find(op.id); scenes[i] = { ...scenes[i], variant: op.variant ?? (scenes[i].variant ?? 0) + 1 }; }
    else if (op.op === "delete") { const i = find(op.id); if (scenes.length === 1) throw new SceneEditError("LAST_SCENE", "a video needs at least one scene"); scenes.splice(i, 1); }
    else if (op.op === "reorder") {
      const same = op.ids.length === scenes.length && new Set(op.ids).size === scenes.length && op.ids.every(id => scenes.some(s => s.id === id));
      if (!same) throw new SceneEditError("BAD_REORDER", "reorder must list every current scene id exactly once");
      scenes = op.ids.map(id => scenes[find(id)]);
    } else volume = op.volume;
  }
  scenes = scenes.map((s, order) => ({ ...s, order }));
  const totalFrames = scenes.reduce((a, s) => a + s.targetFrames, 0);
  script = { ...script, revision: script.revision + 1, scenes, totalFrames };
  const fps = Number((wf.nodes.find(n => n.id === "timeline")?.params as any)?.fps) || 30;
  const m = (wf as any).meta; const meta = m ? { ...m, durationSeconds: Math.round(totalFrames / fps) } : m;
  return {
    ...wf, ...(meta ? { meta } : {}),
    nodes: wf.nodes.map(n => n === node ? { ...n, params: { ...n.params, script } } : volume !== undefined && n.type === "core.ambient_bed" ? { ...n, params: { ...n.params, volume } } : n),
  };
}
