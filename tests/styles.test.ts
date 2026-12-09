import { describe, it, expect } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import crypto from "node:crypto"; import { createCanvas } from "@napi-rs/canvas";
import { runWorkflow, RunStore } from "../src/runtime/index.js"; import "../src/nodes/index.js";
import { StyleSchema, getRenderer, loadStyles, getStyle } from "../src/renderer/styles.js"; import { ensureFonts, drawCaption } from "../src/renderer/common.js"; import { ffprobe, fullDecode } from "../src/renderer/ffmpeg.js";

const IDS = ["SF02", "SF03", "SF04"], MOTIFS = ["run", "discover", "dilemma", "choice", "resolve", "unknown-motif"];
const scene = (motif: string, seed = 7) => ({ index: 0, count: 1, motif, startFrame: 0, endFrame: 60, seed, captions: [{ startFrame: 0, endFrame: 60, text: "A short caption for the test." }] });
function frame(id: string, motif: string, lf: number, w = 270, h = 480, seed = 7) {
  ensureFonts(); const st = getStyle(id), r = getRenderer(st.rendererKey)!, cv = createCanvas(w, h), c = cv.getContext("2d"); c.scale(w / 1080, h / 1920);
  r.drawScene(c, st, scene(motif, seed), lf); drawCaption(c, st, scene(motif, seed), lf); return crypto.createHash("sha256").update(Buffer.from(cv.data())).digest("hex");
}

describe("SF02-SF04 presets", () => {
  it.each(IDS)("%s preset validates against StyleSchema and has an installed renderer", id => {
    const raw = JSON.parse(fs.readFileSync(path.resolve("presets", id + ".json"), "utf8")); const s = StyleSchema.parse(raw);
    expect(s.id).toBe(id); expect(getRenderer(s.rendererKey)).toBeDefined(); expect(loadStyles().map(x => x.id)).toContain(id);
    expect(s.caption.safeMargins).toEqual({ side: 0.08, top: 0.12, bottom: 0.2 });
  });
  it.each(IDS)("%s draws all motifs (and unknown) without throwing, at several frames, non-empty", id => {
    for (const m of MOTIFS) for (const lf of [0, 1, 30, 59]) expect(() => frame(id, m, lf)).not.toThrow();
    expect(new Set(MOTIFS.slice(0, 5).map(m => frame(id, m, 40))).size).toBe(5); // each motif looks different
  });
  it.each(IDS)("%s is deterministic for (seed, frame) and varies with frame/seed", id => {
    for (const m of MOTIFS.slice(0, 5)) { expect(frame(id, m, 33)).toBe(frame(id, m, 33)); }
    expect(frame(id, "run", 10)).not.toBe(frame(id, "run", 20));
  });
  it("different styles draw different pixels for the same scene", () => {
    for (const m of MOTIFS.slice(0, 5)) { const hs = ["SF01", ...IDS].map(id => frame(id, m, 40)); expect(new Set(hs).size).toBe(4); }
  });
});

describe("real render through core.render_scenes", () => {
  const script = (() => { const s = JSON.parse(fs.readFileSync("tests/fixtures/last-lantern.script.json", "utf8")); s.scenes = s.scenes.slice(0, 2).map((x: any, i: number) => ({ ...x, targetFrames: 30, order: i })); s.totalFrames = 60; return s; })();
  it.each(IDS)("%s: 2 s 540x960 MP4 passes ffprobe + decode", async id => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-style-")), store = new RunStore(root);
    const N = (i: string, type: string, params: any = {}) => ({ id: i, type, version: 1, params, position: { x: 0, y: 0 } });
    const E = (i: string, f: string, fp: string, t: string, tp: string) => ({ id: i, from: { nodeId: f, port: fp }, to: { nodeId: t, port: tp } });
    const wf = { schemaVersion: 1, id: "t", revision: 1, name: "t", outputs: [], nodes: [N("src", "core.script_inline", { script }), N("st", "core.style_preset", { styleId: id }), N("tl", "core.scene_timeline"), N("r", "core.render_scenes", { scale: 0.5 }), N("a", "core.assemble")],
      edges: [E("1", "src", "script", "tl", "script"), E("2", "st", "style", "tl", "style"), E("3", "tl", "timeline", "r", "timeline"), E("4", "st", "style", "r", "style"), E("5", "r", "segments", "a", "segments")] };
    const res = await runWorkflow(wf as any, { dataRoot: root, store }); expect(res.status).toBe("succeeded");
    const v = (res.nodes.a.outputs as any).video, file = path.join(root, v.path), pr = await ffprobe(file), vs = pr.streams.find((s: any) => s.codec_type === "video");
    expect([vs.width, vs.height, vs.codec_name, vs.pix_fmt]).toEqual([540, 960, "h264", "yuv420p"]); expect(parseFloat(pr.format.duration)).toBeGreaterThan(1.9);
    expect((await fullDecode(file)).ok).toBe(true);
  }, 120000);
});
