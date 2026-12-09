import { z } from "zod";

export const PORT_TYPES = ["STRING","NUMBER","BOOLEAN","BRIEF","STYLE","SCRIPT","SCENE_LIST","STORYBOARD","IMAGE","IMAGE_LIST","MASK","AUDIO","VIDEO","CAPTIONS","TIMELINE","MIX","FILE","QA_REPORT","APPROVAL","EXPORT","POST_METADATA","ACCOUNT_REF","PUBLISH_PLAN","CONSENT","PUBLISH_RECEIPT"] as const;
export type PortType = (typeof PORT_TYPES)[number];

export const AssetRef = z.object({
  kind: z.literal("asset"),
  id: z.string(),
  path: z.string(), // relative to data root, never absolute
  sha256: z.string(),
  size: z.number().int().nonnegative(),
  mime: z.string(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  durationMs: z.number().optional(),
  fps: z.number().optional(),
  origin: z.string().default("generated"),
  license: z.string().default("project-owned"),
  meta: z.record(z.unknown()).optional(),
});
export type AssetRef = z.infer<typeof AssetRef>;

export const SceneInput = z.object({
  id: z.string(), order: z.number().int(),
  narration: z.string(), visualDescription: z.string(), captionText: z.string(),
  targetFrames: z.number().int().positive(), sfxCue: z.string().optional(),
  motif: z.string().optional(),
  /** Visual variation counter. Absent = original look; bumping it re-seeds only this scene so only its segment re-renders. */
  variant: z.number().int().min(0).optional(),
});
export const Script = z.object({
  projectId: z.string().default("local"), revision: z.number().int().default(1),
  title: z.string().optional(), language: z.string().default("en"),
  hooks: z.array(z.string()).default([]), selectedHook: z.number().int().default(0),
  scenes: z.array(SceneInput).min(1), totalFrames: z.number().int().positive(),
});
export type Script = z.infer<typeof Script>;

export const NodeInstance = z.object({
  id: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  type: z.string(), version: z.number().int().default(1),
  params: z.record(z.unknown()).default({}),
  position: z.object({ x: z.number(), y: z.number() }).default({ x: 0, y: 0 }),
  label: z.string().optional(), disabled: z.boolean().optional(),
});
export const Edge = z.object({
  id: z.string(),
  from: z.object({ nodeId: z.string(), port: z.string() }),
  to: z.object({ nodeId: z.string(), port: z.string() }),
});
export const Workflow = z.object({
  schemaVersion: z.literal(1), id: z.string(), revision: z.number().int().default(1),
  name: z.string(), nodes: z.array(NodeInstance).max(200), edges: z.array(Edge).max(1000),
  outputs: z.array(z.object({ nodeId: z.string(), port: z.string() })).default([]),
  viewport: z.object({ x: z.number(), y: z.number(), zoom: z.number() }).optional(),
  groups: z.array(z.unknown()).optional(), annotations: z.array(z.unknown()).optional(),
  customized: z.boolean().optional(),
});
export type Workflow = z.infer<typeof Workflow>;
export type NodeInstance = z.infer<typeof NodeInstance>;
export type Edge = z.infer<typeof Edge>;

export type NodeStatus = "queued"|"running"|"cached"|"waiting_approval"|"succeeded"|"failed"|"cancelled"|"skipped"|"blocked";
export type RunStatus = "running"|"succeeded"|"failed"|"cancelled"|"waiting_approval";
