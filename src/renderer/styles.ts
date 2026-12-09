import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url"; import { z } from "zod";
import type { StyleSpec, StyleRenderer } from "./types.js"; import { sf01 } from "./sf01.js";
import { sf02 } from "./sf02.js";
import { sf03 } from "./sf03.js";
import { sf04 } from "./sf04.js";
import { loadUserStyles } from "./variants.js";
const here = path.dirname(fileURLToPath(import.meta.url));
export const StyleSchema = z.object({
  id: z.string(), version: z.number().int(), name: z.string(), category: z.string(), tags: z.array(z.string()), rendererKey: z.string(),
  palette: z.record(z.string()), typography: z.object({ family: z.string(), size: z.number(), weight: z.number() }),
  caption: z.object({ position: z.enum(["bottom", "center"]), maxLines: z.number().int(), safeMargins: z.object({ side: z.number(), top: z.number(), bottom: z.number() }) }),
  motion: z.object({ tempo: z.number(), transitionFrames: z.number().int() }), license: z.string(), imagePrompt: z.string().optional(), description: z.string(), recommendedUse: z.string(), variantOf: z.string().optional(), complexity: z.enum(["low", "medium", "high"]),
});
const renderers = new Map<string, StyleRenderer>();
export function registerRenderer(r: StyleRenderer) { renderers.set(r.key, r); }
registerRenderer(sf01);
registerRenderer(sf02);
registerRenderer(sf03);
registerRenderer(sf04);
export function getRenderer(key: string): StyleRenderer | undefined { return renderers.get(key); }
const PRESETS = path.resolve(here, "../../presets");
export function loadStyles(dir = PRESETS): StyleSpec[] {
  const out: StyleSpec[] = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".json")).sort()) {
    const s = StyleSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
    if (!renderers.has(s.rendererKey)) { continue; } // preset without an implemented renderer is not offered as working
    out.push(s);
  }
  if (dir === PRESETS) for (const v of loadUserStyles(j => StyleSchema.parse(j) as StyleSpec, k => renderers.has(k))) if (!out.some(x => x.id === v.id)) out.push(v); // user variants never shadow a built-in
  return out;
}
export function getStyle(id: string): StyleSpec { const s = loadStyles().find(s => s.id === id); if (!s) throw new Error(`style ${id} not found or renderer not implemented`); return s; }
