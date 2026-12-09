import fs from "node:fs"; import path from "node:path"; import { z } from "zod";
import { createCanvas } from "@napi-rs/canvas";
import type { StyleSpec } from "./types.js";
import { getRenderer } from "./styles.js"; import { ensureFonts, drawCaption } from "./common.js";

/**
 * Only knobs the built-in renderers actually honour (checked against the renderer code): the caption plate/text colours, caption position, line count,
 * side/bottom margins, font size and weight (bundled Inter 400/600/700) and the scene-to-scene fade. Scene artwork colours are hardcoded in each renderer, so they are NOT offered.
 */
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "colour must be #RRGGBB");
export const VariantOverrides = z.object({
  palette: z.object({ captionPlate: hex, captionText: hex }).partial().strict().optional(),
  typography: z.object({ size: z.number().min(36).max(96), weight: z.union([z.literal(400), z.literal(600), z.literal(700)]) }).partial().strict().optional(),
  caption: z.object({ position: z.enum(["bottom", "center"]), maxLines: z.number().int().min(1).max(4), safeMargins: z.object({ side: z.number().min(0.02).max(0.3), bottom: z.number().min(0.05).max(0.35) }).partial().strict() }).partial().strict().optional(),
  motion: z.object({ transitionFrames: z.number().int().min(0).max(20) }).partial().strict().optional(),
}).strict();
export type VariantOverrides = z.infer<typeof VariantOverrides>;
export const VariantName = z.string().trim().min(1).max(60);
export const VARIANT_ID = /^[A-Za-z0-9]+-v\d{1,4}$/;

const lum = (h: string) => { const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
export const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

export class VariantError extends Error { constructor(message: string, public code: "INVALID" | "NOT_FOUND" | "IN_USE" | "COLLISION" = "INVALID") { super(message); } }

/** Builds a variant without touching the base. Throws VariantError for unreadable captions or unknown palette entries. Returns warnings for readable-but-weak contrast. */
export function buildVariant(base: StyleSpec, id: string, name: string, raw: unknown): { style: StyleSpec; warnings: string[] } {
  const parsed = VariantOverrides.safeParse(raw); if (!parsed.success) throw new VariantError(parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; "));
  const o = parsed.data; if ((base as any).variantOf) throw new VariantError("make variants from a built-in style, not from another variant");
  const style: StyleSpec & { variantOf: string } = { ...base, id, name, variantOf: base.id, version: 1,
    palette: { ...base.palette, ...(o.palette ?? {}) }, typography: { ...base.typography, ...(o.typography ?? {}) },
    caption: { ...base.caption, ...(o.caption ?? {}), safeMargins: { ...base.caption.safeMargins, ...(o.caption?.safeMargins ?? {}) } }, motion: { ...base.motion, ...(o.motion ?? {}) },
    license: `${base.license} (user variant)`, description: `${name}: ${base.name} with your caption look.` };
  const warnings: string[] = []; const plate = style.palette.captionPlate, text = style.palette.captionText;
  if (plate && text) { const c = contrast(plate, text); if (c < 3) throw new VariantError(`caption text would be hard to read (contrast ${c.toFixed(1)}:1, needs at least 3:1)`); if (c < 4.5) warnings.push(`caption contrast is ${c.toFixed(1)}:1; 4.5:1 or more is easier to read`); }
  return { style, warnings };
}

let userDir: string | undefined;
export const setUserStylesDir = (dir: string | undefined) => { userDir = dir; };
export function loadUserStyles(parse: (j: unknown) => StyleSpec, has: (key: string) => boolean): StyleSpec[] {
  if (!userDir || !fs.existsSync(userDir)) return []; const out: StyleSpec[] = [];
  for (const f of fs.readdirSync(userDir).filter(f => f.endsWith(".json")).sort()) { try { const s = parse(JSON.parse(fs.readFileSync(path.join(userDir, f), "utf8"))); if (VARIANT_ID.test(s.id) && has(s.rendererKey)) out.push(s); } catch { /* ignore a damaged file; never crash style listing */ } }
  return out;
}
export function saveVariant(style: StyleSpec) {
  if (!userDir) throw new VariantError("custom styles are not available here"); fs.mkdirSync(userDir, { recursive: true }); const f = path.join(userDir, `${style.id}.json`); const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(style, null, 2), { flag: "w" }); fs.renameSync(tmp, f);
}
export function deleteVariant(id: string) { if (!userDir || !VARIANT_ID.test(id)) throw new VariantError("not a custom style", "NOT_FOUND"); const f = path.join(userDir, `${id}.json`); if (!fs.existsSync(f)) throw new VariantError(`custom style ${id} not found`, "NOT_FOUND"); fs.rmSync(f); }
export function nextVariantId(baseId: string, existing: string[]) { const b = baseId.replace(/[^A-Za-z0-9]/g, ""); let n = 1; while (existing.includes(`${b}-v${n}`)) n++; return `${b}-v${n}`; }

const MOTIFS = ["run", "discover", "dilemma", "choice", "resolve"];
/** One 540x960 PNG of a sample scene with a sample caption, so a colour or size change can be judged before saving. */
export function previewVariant(style: StyleSpec, motif = "discover", caption = "She steps forward and tells the whole truth."): Buffer {
  const r = getRenderer(style.rendererKey); if (!r) throw new VariantError("renderer not installed"); ensureFonts();
  const cv = createCanvas(1080, 1920), c = cv.getContext("2d"); const m = MOTIFS.includes(motif) ? motif : "discover"; const dur = 90;
  const scene = { index: 1, count: 5, motif: m, startFrame: 0, endFrame: dur, seed: 117, captions: [{ startFrame: 0, endFrame: dur, text: caption.slice(0, 200) }] };
  r.drawScene(c as any, style, scene, 68); drawCaption(c as any, style, scene, 68);
  const out = createCanvas(540, 960); out.getContext("2d").drawImage(cv as any, 0, 0, 540, 960); return out.toBuffer("image/png");
}
