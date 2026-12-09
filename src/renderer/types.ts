import type { SKRSContext2D } from "@napi-rs/canvas";
export type Ctx = SKRSContext2D;
export interface CaptionSeg { startFrame: number; endFrame: number; text: string }
export interface SceneRender {
  index: number; count: number; motif: string; startFrame: number; endFrame: number; seed: number;
  captions: CaptionSeg[]; // frames are global timeline frames
}
export interface StyleSpec {
  id: string; version: number; name: string; category: string; tags: string[]; rendererKey: string;
  palette: Record<string, string>;
  typography: { family: string; size: number; weight: number };
  caption: { position: "bottom" | "center"; maxLines: number; safeMargins: { side: number; top: number; bottom: number } };
  motion: { tempo: number; transitionFrames: number };
  /** set on user variants: the built-in style they were made from */ variantOf?: string; license: string; /** text-to-image look for ComfyUI scene images */ imagePrompt?: string; description: string; recommendedUse: string; complexity: "low" | "medium" | "high";
}
export interface StyleRenderer {
  key: string; version: number;
  /** draw one frame of a scene into a canvas whose design space is 1080x1920 (already scaled) */
  drawScene(c: Ctx, style: StyleSpec, scene: SceneRender, localFrame: number): void;
}
