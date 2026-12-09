import { describe, it, expect, beforeEach, afterEach } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { spawnSync } from "node:child_process";
import { dominantColours, captionColours, suggestBase } from "../src/renderer/reference.js"; import { contrast } from "../src/renderer/variants.js"; import { createServer, type StudioServer } from "../src/api/server.js";

describe("reference analyzer maths", () => {
  it("finds the dominant colours with their shares", () => {
    const px = new Uint8Array(100 * 3); for (let i = 0; i < 100; i++) { const red = i < 70; px.set(red ? [200, 20, 20] : [20, 20, 200], i * 3); }
    const c = dominantColours(px, 2); expect(c).toHaveLength(2); expect(c[0].share).toBeCloseTo(0.7, 2); expect(c[0].hex).toBe("#c81414"); expect(c[1].hex).toBe("#1414c8");
  });
  it("always picks readable caption colours (>= 4.5:1) for any reference palette", () => {
    for (const sw of [["#ffffff"], ["#000000"], ["#ff0000", "#00ff00"], ["#808080"], ["#f0e0c0", "#d0b080"], ["#ffff00"], ["#0000ff"]]) { const r = captionColours(sw.map(hex => ({ hex, share: 1 / sw.length }))); expect(contrast(r.captionPlate, r.captionText)).toBeGreaterThanOrEqual(4.5); }
  });
  it("maps brightness/saturation/pacing to a built-in look", () => {
    expect(suggestBase("dark", "muted", false).baseId).toBe("SF02"); expect(suggestBase("dark", "vivid", false).baseId).toBe("SF03"); expect(suggestBase("bright", "balanced", false).baseId).toBe("SF04"); expect(suggestBase("mid", "balanced", false).baseId).toBe("SF01"); expect(suggestBase("mid", "vivid", true).baseId).toBe("SF03");
  });
});

let root: string, S: StudioServer; beforeEach(async () => { root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-ref-")); S = await createServer({ dataRoot: root, projectRoot: process.cwd() }); }); afterEach(async () => { await S.close(); });
const ff = (args: string[]) => { const r = spawnSync("ffmpeg", ["-y", "-v", "error", ...args]); if (r.status !== 0) throw new Error(String(r.stderr)); };
const post = (body: Buffer, name: string) => S.app.inject({ method: "POST", url: `/api/styles/analyze-reference?name=${name}`, payload: body, headers: { "content-type": "application/octet-stream" } });
describe("analyze-reference endpoint", () => {
  it("analyses a dark vertical image, a bright image and a fast-cut video; rejects junk; stores nothing", async () => {
    const dark = path.join(root, "d.png"), bright = path.join(root, "b.png"), vid = path.join(root, "v.mp4");
    ff(["-f", "lavfi", "-i", "color=c=0x101826:s=270x480:d=1", "-frames:v", "1", dark]); ff(["-f", "lavfi", "-i", "color=c=0xf4ead8:s=270x480:d=1", "-frames:v", "1", bright]);
    ff(["-f", "lavfi", "-i", "color=c=red:s=270x480:d=1:r=25", "-f", "lavfi", "-i", "color=c=blue:s=270x480:d=1:r=25", "-f", "lavfi", "-i", "color=c=green:s=270x480:d=1:r=25", "-f", "lavfi", "-i", "color=c=yellow:s=270x480:d=1:r=25", "-filter_complex", "[0][1][2][3]concat=n=4:v=1:a=0", "-pix_fmt", "yuv420p", vid]);
    const d = await post(fs.readFileSync(dark), "d.png"); expect(d.statusCode).toBe(200); expect(d.json()).toMatchObject({ kind: "image", vertical: true, brightness: "dark", suggestion: { baseId: "SF02" } }); const dc = d.json().colours[0].hex as string; [0x10, 0x18, 0x26].forEach((v, i) => expect(Math.abs(parseInt(dc.slice(1 + 2 * i, 3 + 2 * i), 16) - v)).toBeLessThanOrEqual(3)); // video-range rounding
    const b = (await post(fs.readFileSync(bright), "b.png")).json(); expect(b).toMatchObject({ brightness: "bright", suggestion: { baseId: "SF04" } }); expect(b.pacing).toBeUndefined();
    const v = (await post(fs.readFileSync(vid), "v.mp4")).json(); expect(v).toMatchObject({ kind: "video", vertical: true, pacing: { label: "fast" } }); expect(v.pacing.cutsPerSec).toBeGreaterThan(0.4); expect(v.suggestion.overrides.motion.transitionFrames).toBe(3);
    expect(contrast(v.suggestion.overrides.palette.captionPlate, v.suggestion.overrides.palette.captionText)).toBeGreaterThanOrEqual(4.5);
    expect((await post(Buffer.from("not an image ".repeat(20)), "x.png")).statusCode).toBe(422); expect((await post(fs.readFileSync(dark), "x.exe")).statusCode).toBe(422);
    expect(fs.readdirSync(root).filter(f => /ref/i.test(f) && !/\.(png|mp4)$/.test(f))).toEqual([]); // nothing from the reference is kept in the data dir
    // the suggestion is accepted by the variant builder as-is
    const mk = await S.app.inject({ method: "POST", url: "/api/styles/variants", payload: { baseId: v.suggestion.baseId, name: "From ref", overrides: v.suggestion.overrides } }); expect(mk.statusCode).toBe(201);
  }, 60000);
});
