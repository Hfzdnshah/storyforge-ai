import { describe, it, expect, beforeAll } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { runWorkflow, RunStore } from "../src/runtime/index.js"; import "../src/nodes/index.js";
import { resolveVoicePath, probeVoice, speechSpan, loudnorm, ttsDoctor } from "../src/nodes/voice.js"; import { findOnPath } from "../src/nodes/tts.js";
import { buildTimeline, alignTimelineToVoice } from "../src/nodes/timeline.js"; import { Script } from "../src/schema/index.js"; import { run, ffprobe } from "../src/renderer/ffmpeg.js";

const script = Script.parse(JSON.parse(fs.readFileSync("tests/fixtures/last-lantern.script.json", "utf8")));
const base = path.join(os.tmpdir(), `sf-voice-${process.pid}`); const data = path.join(base, "data"); const outside = path.join(base, "outside"); const fakeBin = path.join(base, "bin");
const N = (id: string, type: string, params: any = {}) => ({ id, type, version: 1, params, position: { x: 0, y: 0 } });
const E = (id: string, f: string, fp: string, t: string, tp: string) => ({ id, from: { nodeId: f, port: fp }, to: { nodeId: t, port: tp } });
const W = (nodes: any[], edges: any[]) => ({ schemaVersion: 1, id: "v", revision: 1, name: "v", nodes, edges, outputs: [] });

beforeAll(async () => {
  for (const d of [data, outside, fakeBin]) fs.mkdirSync(d, { recursive: true });
  // 6 s file: 1 s leading silence, 4 s tone, 1 s trailing silence (quiet, so normalisation must raise it)
  const r = await run("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=1", "-f", "lavfi", "-i", "sine=f=220:d=4", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=1", "-filter_complex", "[1:a]volume=0.05[t];[0:a][t][2:a]concat=n=3:v=0:a=1", path.join(data, "narr.wav")]); if (r.code) throw new Error(r.stderr);
  fs.copyFileSync(path.join(data, "narr.wav"), path.join(outside, "narr.wav")); fs.writeFileSync(path.join(data, "notes.wav"), "not audio at all"); fs.writeFileSync(path.join(data, "x.txt"), "hi");
  fs.symlinkSync(path.join(outside, "narr.wav"), path.join(data, "link.wav"));
  // fake espeak-ng: reads stdin text, writes 0.1 s per word of tone to the -w target
  fs.writeFileSync(path.join(fakeBin, "espeak-ng"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "eSpeak NG fake 1.0"; exit 0; fi\nwhile [ $# -gt 0 ]; do if [ "$1" = "-w" ]; then out="$2"; fi; shift; done\nwords=$(wc -w | tr -d ' ')\nd=$(awk "BEGIN{print $words*0.2}")\nexec ffmpeg -y -v error -f lavfi -i "sine=f=200:d=$d" "$out"\n`, { mode: 0o755 });
});

describe("imported voice validation", () => {
  it("accepts a file inside the data dir", () => { expect(resolveVoicePath(data, "narr.wav")).toBe(fs.realpathSync(path.join(data, "narr.wav"))); });
  it("rejects traversal, absolute outside paths, symlink escapes, bad extension, missing file", () => {
    expect(() => resolveVoicePath(data, "../outside/narr.wav")).toThrow(/inside the project data dir/);
    expect(() => resolveVoicePath(data, path.join(outside, "narr.wav"))).toThrow(/inside the project data dir/);
    expect(() => resolveVoicePath(data, "link.wav")).toThrow(/inside the project data dir/);
    expect(() => resolveVoicePath(data, "x.txt")).toThrow(/unsupported audio extension/);
    expect(() => resolveVoicePath(data, "nope.wav")).toThrow(/not found/);
  });
  it("ffprobe gate rejects non-audio content with an audio extension", async () => { await expect(probeVoice(path.join(data, "notes.wav"))).rejects.toThrow(/ffprobe rejected/); });
  it("probes real audio", async () => { const p = await probeVoice(path.join(data, "narr.wav")); expect(p.durationSec).toBeGreaterThan(5.9); });
});

describe("loudness + speech span", () => {
  it("normalises to target loudness and finds the speech span", async () => {
    const out = path.join(base, "norm.wav"); await loudnorm(path.join(data, "narr.wav"), out, { lufs: -16, tp: -1.5 });
    const m = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", out, "-af", "loudnorm=I=-16:TP=-1.5:print_format=json", "-f", "null", "-"]); const j = JSON.parse(/\{[^{}]*"input_i"[^{}]*\}/.exec(m.stderr)![0]);
    expect(Math.abs(parseFloat(j.input_i) + 16)).toBeLessThan(1.5); expect(parseFloat(j.input_tp)).toBeLessThan(-1);
    const pr = await ffprobe(out); expect(pr.streams[0].channels).toBe(2); expect(pr.streams[0].sample_rate).toBe("44100");
    const sp = await speechSpan(out, parseFloat(pr.format.duration)); expect(sp.startSec).toBeGreaterThan(0.8); expect(sp.startSec).toBeLessThan(1.3); expect(sp.endSec).toBeGreaterThan(4.7); expect(sp.endSec).toBeLessThan(5.3);
  });
  it("rejects silence", async () => { const s = path.join(data, "silent.wav"); await run("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=2", s]); await expect(loudnorm(s, path.join(base, "s.wav"), { lufs: -16, tp: -1.5 })).rejects.toThrow(/silent/); });
});

describe("caption alignment", () => {
  const tl = buildTimeline(script, { fps: 30, width: 1080, height: 1920, seed: 42 });
  it("default timeline is unchanged and labelled estimated", () => { expect(tl.captionAccuracy).toBe("estimated-from-word-count"); expect(alignTimelineToVoice(tl, {})).toBe(tl); });
  it("speech span: captions stay inside scenes, ordered, shifted to the measured window, label changes", () => {
    const al = alignTimelineToVoice(tl, { speech: { startSec: 2, endSec: 26 } }); expect(al.captionAccuracy).toBe("measured-speech-span-word-proportional"); expect(al.totalFrames).toBe(tl.totalFrames);
    for (const s of al.scenes) { let prev = 0; for (const c of s.captions) { expect(c.start).toBeGreaterThanOrEqual(prev); expect(c.end).toBeGreaterThan(c.start); expect(c.end).toBeLessThanOrEqual(s.end - s.start); prev = c.end; } }
    expect(al.scenes[0].captions[0].start).toBe(60); expect(al.scenes.at(-1)!.captions.at(-1)!.end).toBeLessThanOrEqual(al.scenes.at(-1)!.end - al.scenes.at(-1)!.start);
    expect(JSON.stringify(al.scenes.map(s => [s.start, s.end]))).toBe(JSON.stringify(tl.scenes.map(s => [s.start, s.end])));
  });
  it("per-scene spans take precedence and use real durations", () => {
    const s0 = tl.scenes[0]; const al = alignTimelineToVoice(tl, { sceneSpans: [{ id: s0.id, startSec: s0.start / 30, endSec: s0.start / 30 + 1.5 }] });
    expect(al.captionAccuracy).toBe("measured-from-tts-scene-durations"); expect(al.scenes[0].captions.at(-1)!.end).toBe(45); expect(al.scenes[1].captions).toEqual(tl.scenes[1].captions);
  });
});

describe("local TTS adapter", () => {
  it("doctor reports not-installed clearly when the engine is absent", async () => { const d = await ttsDoctor(path.join(base, "emptybin")); expect(d.map(x => x.engine).sort()).toEqual(["espeak-ng", "piper"]); for (const x of d) { expect(x.status).toBe("not-installed"); expect(x.detail).toMatch(/not found on PATH.*never downloads/); } });
  it("doctor reports installed + version for a present engine", async () => { const d = await ttsDoctor(fakeBin); expect(d.find(x => x.engine === "espeak-ng")).toMatchObject({ status: "installed", version: "eSpeak NG fake 1.0" }); expect(findOnPath("espeak-ng", fakeBin)).toBeTruthy(); });
  const scriptTl = () => W([N("s", "core.load_script", { file: "tests/fixtures/last-lantern.script.json" }), N("st", "core.style_preset", { styleId: "SF01" }), N("tl", "core.scene_timeline"), N("tts", "voice.tts_local", { engine: "espeak-ng" }), N("al", "voice.align_captions")],
    [E("1", "s", "script", "tl", "script"), E("2", "st", "style", "tl", "style"), E("3", "tl", "timeline", "tts", "timeline"), E("4", "tl", "timeline", "al", "timeline"), E("5", "tts", "voice", "al", "voice")]);
  it("node fails with a clear 'not installed' error", async () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-t-")); const r = await runWorkflow(scriptTl(), { dataRoot: root, store: new RunStore(root), services: { projectRoot: process.cwd(), ttsPath: path.join(base, "emptybin") } }); expect(r.status).toBe("failed"); expect(r.nodes.tts.error).toMatch(/not installed/); });
  it("with an engine present: synthesises per scene, aligns captions from real durations", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-t-")); const r = await runWorkflow(scriptTl(), { dataRoot: root, store: new RunStore(root), services: { projectRoot: process.cwd(), ttsPath: fakeBin + path.delimiter + (process.env.PATH ?? "") } });
    expect(r.nodes.tts.error).toBeUndefined(); expect(r.status).toBe("succeeded"); const voice = (r.nodes.tts.outputs as any).voice; expect(voice.meta.sceneSpans.length).toBe(5); expect(voice.durationMs).toBe(30000);
    const tl = (r.nodes.al.outputs as any).timeline; expect(tl.captionAccuracy).toBe("measured-from-tts-scene-durations");
    const pr = await ffprobe(path.join(root, voice.path)); expect(parseFloat(pr.format.duration)).toBeCloseTo(30, 1);
  }, 60000);
});

describe("voice feeds the mixer end to end", () => {
  it("import -> align -> mix(with bed) yields timeline-length stereo audio and measured labels", async () => {
    const wf = W([N("s", "core.load_script", { file: "tests/fixtures/last-lantern.script.json" }), N("st", "core.style_preset", { styleId: "SF01" }), N("tl", "core.scene_timeline"), N("bed", "core.ambient_bed"), N("v", "voice.import", { file: "narr.wav" }), N("al", "voice.align_captions"), N("mix", "voice.mix")],
      [E("1", "s", "script", "tl", "script"), E("2", "st", "style", "tl", "style"), E("3", "tl", "timeline", "bed", "timeline"), E("4", "tl", "timeline", "al", "timeline"), E("5", "v", "voice", "al", "voice"), E("6", "tl", "timeline", "mix", "timeline"), E("7", "v", "voice", "mix", "voice"), E("8", "bed", "audio", "mix", "bed")]);
    const r = await runWorkflow(wf, { dataRoot: data, store: new RunStore(data), services: { projectRoot: process.cwd() } }); expect(r.nodes.v.error ?? r.nodes.mix.error).toBeUndefined(); expect(r.status).toBe("succeeded");
    expect((r.nodes.al.outputs as any).timeline.captionAccuracy).toBe("measured-speech-span-word-proportional");
    const a = (r.nodes.mix.outputs as any).audio; const pr = await ffprobe(path.join(data, a.path)); expect(parseFloat(pr.format.duration)).toBeCloseTo(30, 1); expect(pr.streams[0].channels).toBe(2);
    const vd = await run("ffmpeg", ["-v", "info", "-i", path.join(data, a.path), "-af", "volumedetect", "-vn", "-f", "null", "-"]); expect(parseFloat(/max_volume: (-?[\d.]+)/.exec(vd.stderr)![1])).toBeLessThan(-0.5);
  }, 90000);
  it("import node rejects a path outside the data dir at run time", async () => { const r = await runWorkflow(W([N("v", "voice.import", { file: "../outside/narr.wav" })], []), { dataRoot: data, store: new RunStore(data), services: {} }); expect(r.status).toBe("failed"); expect(r.nodes.v.error).toMatch(/inside the project data dir/); });
});
