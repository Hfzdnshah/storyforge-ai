// Renders a 5-scene contact sheet per style into data/style-previews/. Usage: tsx scripts/preview-styles.ts [SF02 SF03 ...] [--guides] [--frame=N]
import fs from "node:fs"; import path from "node:path"; import { createCanvas } from "@napi-rs/canvas";
import { loadStyles, getRenderer } from "../src/renderer/styles.js"; import { ensureFonts, drawCaption } from "../src/renderer/common.js";
const MOTIFS = ["run", "discover", "dilemma", "choice", "resolve"];
const CAPS = ["Midnight. The bell stopped. She is running out of time.", "In the well she finds a lantern that glows only for truth.", "Confess the lost letter, or stay silent?", "She steps forward and tells the whole truth.", "The village wakes, and the light stays."];
const args = process.argv.slice(2), guides = args.includes("--guides"), fr = args.find(a => a.startsWith("--frame="));
const only = args.filter(a => /^SF\d+$/.test(a)); const DUR = 90, FRAME = fr ? +fr.slice(8) : 68;
ensureFonts(); const out = path.resolve("data/style-previews"); fs.mkdirSync(out, { recursive: true });
for (const style of loadStyles()) {
  if (only.length && !only.includes(style.id)) continue; const r = getRenderer(style.rendererKey)!; const cw = 432, ch = 768, sheet = createCanvas(cw * 5, ch), sc = sheet.getContext("2d");
  MOTIFS.forEach((m, i) => {
    const cv = createCanvas(1080, 1920), c = cv.getContext("2d"); const scene = { index: i, count: 5, motif: m, startFrame: 0, endFrame: DUR, seed: 100 + i * 17, captions: [{ startFrame: 0, endFrame: DUR, text: CAPS[i] }] };
    const t0 = performance.now(); r.drawScene(c, style, scene, FRAME); drawCaption(c, style, scene, FRAME); const ms = performance.now() - t0;
    if (guides) { c.strokeStyle = "rgba(255,0,255,0.8)"; c.lineWidth = 3; c.strokeRect(86, 230, 1080 - 172, 1920 * 0.68); }
    sc.drawImage(cv as any, i * cw, 0, cw, ch); console.log(`${style.id} ${m} ${ms.toFixed(1)}ms`);
  });
  fs.writeFileSync(path.join(out, `${style.id}.png`), sheet.toBuffer("image/png")); console.log("wrote", path.join(out, `${style.id}.png`));
}
