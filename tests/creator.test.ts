import { describe, it, expect, beforeAll, afterAll } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import "../src/nodes/index.js";
import { compileCreatorWorkflow, heuristicScript, CREATOR_GATE_EDGES } from "../src/creator/template.js";
import { validateWorkflow } from "../src/runtime/index.js"; import { createServer, type StudioServer } from "../src/api/server.js";

const brief = { title: "Why Cats Purr", idea: "Cats purr for far more reasons than contentment", language: "en" as const, durationSeconds: 15 as const, styleId: "SF01" };
const edgesTo = (wf: any, node: string, port: string) => wf.edges.filter((e: any) => e.to.nodeId === node && e.to.port === port).map((e: any) => e.from.nodeId).sort();
const claudeScript = (frames: number[]) => ({ projectId: "c", revision: 1, title: "t", language: "en", hooks: ["h"], selectedHook: 0, totalFrames: frames.reduce((a, b) => a + b, 0),
  scenes: frames.map((f, i) => ({ id: `s${i + 1}`, order: i, narration: `Line ${i + 1} of the story.`, captionText: `Line ${i + 1}`, visualDescription: "v", targetFrames: f })) });

describe("creator template A", () => {
  it("compiles a valid graph with every gate edge, all 19 stages in order", () => {
    for (const d of [15, 30, 60] as const) { const wf = compileCreatorWorkflow({ ...brief, durationSeconds: d }); const v = validateWorkflow(wf); expect(v.issues.filter(i => i.level === "error")).toEqual([]); expect(v.ok).toBe(true); }
    const wf = compileCreatorWorkflow(brief); const t = Object.fromEntries(wf.nodes.map(n => [n.id, n.type]));
    expect(t).toMatchObject({ script: "core.script_inline", approve_script: "review.approve_script", style: "core.style_preset", timeline: "core.scene_timeline", storyboard: "core.storyboard", approve_look: "review.approve_look", opening: "core.timeline_opening", preview_render: "core.render_scenes", preview_assemble: "core.assemble", preview_bed: "core.ambient_bed", preview_mux: "core.mux", approve_preview: "review.approve_preview", final_render: "core.render_scenes", final_assemble: "core.assemble", final_bed: "core.ambient_bed", final_mux: "core.mux", qa: "core.media_qa", approve_export: "review.approve_export", export: "core.export_bundle" });
    expect(wf.nodes.find(n => n.id === "preview_render")!.params).toMatchObject({ scale: 0.5, final: false }); expect(wf.nodes.find(n => n.id === "final_render")!.params).toMatchObject({ final: true, scale: 1 });
    // gates: final render needs all three approvals, preview needs script+look, export needs all four
    expect(edgesTo(wf, "final_render", "gate")).toEqual([...CREATOR_GATE_EDGES.finalRender].sort()); expect(edgesTo(wf, "final_render", "gate")).toEqual(["approve_look", "approve_preview", "approve_script"]);
    expect(edgesTo(wf, "preview_render", "gate")).toEqual(["approve_look", "approve_script"]);
    expect(edgesTo(wf, "export", "gate")).toEqual(["approve_export", "approve_look", "approve_preview", "approve_script"]);
    // data dependencies (script flows through the approval node; opening branch feeds preview only)
    expect(edgesTo(wf, "timeline", "script")).toEqual(["approve_script"]); expect(edgesTo(wf, "preview_render", "timeline")).toEqual(["opening"]); expect(edgesTo(wf, "final_render", "timeline")).toEqual(["timeline"]);
    expect(edgesTo(wf, "approve_look", "in")).toEqual(["storyboard"]); expect(edgesTo(wf, "approve_preview", "in")).toEqual(["preview_mux"]); expect(edgesTo(wf, "qa", "video")).toEqual(["final_mux"]); expect(edgesTo(wf, "export", "qa")).toEqual(["qa"]);
    expect(wf.outputs).toEqual([{ nodeId: "export", port: "export" }]);
  });
  it("voice-over option inserts TTS + align + mix nodes on both branches and keeps gates", () => {
    const wf = compileCreatorWorkflow({ ...brief, voice: { engine: "espeak-ng", wpm: 140 } }); const v = validateWorkflow(wf); expect(v.issues.filter(i => i.level === "error")).toEqual([]);
    expect(wf.meta.voice).toBe("espeak-ng"); expect(wf.nodes.find(n => n.id === "final_voice")!.params).toMatchObject({ engine: "espeak-ng", wpm: 140 });
    expect(edgesTo(wf, "preview_render", "timeline")).toEqual(["preview_align"]); expect(edgesTo(wf, "final_render", "timeline")).toEqual(["final_align"]); expect(edgesTo(wf, "export", "timeline")).toEqual(["final_align"]);
    expect(edgesTo(wf, "final_mux", "audio")).toEqual(["final_mixv"]); expect(edgesTo(wf, "final_mixv", "bed")).toEqual(["final_bed"]); expect(edgesTo(wf, "preview_mux", "audio")).toEqual(["preview_mixv"]);
    expect(edgesTo(wf, "final_render", "gate")).toEqual(["approve_look", "approve_preview", "approve_script"]);
    expect(compileCreatorWorkflow(brief).nodes.some(n => n.type === "voice.tts_local")).toBe(false);
    const vp = (l: "en" | "ms", v?: string) => compileCreatorWorkflow({ ...brief, language: l, voice: { engine: "espeak-ng", ...(v ? { voice: v } : {}) } }).nodes.find(n => n.id === "final_voice")!.params;
    expect(vp("ms")).toMatchObject({ voice: "ms" }); expect(vp("en")).toMatchObject({ voice: "en" }); expect(vp("ms", "id")).toMatchObject({ voice: "id" });
    expect(() => compileCreatorWorkflow({ ...brief, voice: { engine: "espeak-ng", voice: "en; rm -rf /" } })).toThrow();
  });
  it("heuristic fallback is labelled and splits duration into 5 scenes", () => {
    const wf = compileCreatorWorkflow({ ...brief, durationSeconds: 30, language: "ms" }); expect(wf.meta).toMatchObject({ heuristic: true, scriptSource: "heuristic-offline", durationSeconds: 30, language: "ms" });
    const sn = wf.nodes.find(n => n.id === "script")!; expect(sn.params.heuristic).toBe(true); expect(sn.label).toMatch(/heuristic/i);
    const s: any = (sn.params as any).script; expect(s.scenes).toHaveLength(5); expect(s.totalFrames).toBe(900); expect(s.title).toMatch(/heuristic/); expect(s.scenes.reduce((a: number, x: any) => a + x.targetFrames, 0)).toBe(900); expect(s.scenes[1].narration).toBe("Inilah sebab ia penting.");
    expect(heuristicScript({ ...brief, durationSeconds: 15 }).scenes.map(x => x.targetFrames)).toEqual([90, 90, 90, 90, 90]);
  });
  it("Claude-authored script import is preferred and not marked heuristic", () => {
    const wf = compileCreatorWorkflow({ ...brief, script: claudeScript([60, 60, 60]) }); expect(wf.meta).toMatchObject({ heuristic: false, scriptSource: "claude-json", durationSeconds: 6 });
    expect(validateWorkflow(wf).ok).toBe(true);
    expect(() => compileCreatorWorkflow({ ...brief, script: { ...claudeScript([60, 60]), totalFrames: 999 } })).toThrow(/totalFrames/);
    expect(() => compileCreatorWorkflow({ ...brief, durationSeconds: 20 })).toThrow(); expect(() => compileCreatorWorkflow({ ...brief, language: "fr" })).toThrow();
  });
  it("unknown style id still compiles (style is resolved at run time and fails there)", () => { expect(validateWorkflow(compileCreatorWorkflow({ ...brief, styleId: "NOPE" })).ok).toBe(true); });
});

describe("creator API", () => {
  let S: StudioServer;
  beforeAll(async () => { S = await createServer({ dataRoot: fs.mkdtempSync(path.join(os.tmpdir(), "sf-creator-")), projectRoot: process.cwd() }); });
  afterAll(async () => { await S.close(); });
  const call = async (method: string, url: string, payload?: any) => { const r = await S.app.inject({ method: method as any, url, payload }); return { status: r.statusCode, body: r.json() as any }; };
  const wait = async (id: string) => { for (let i = 0; i < 4000; i++) { const r = (await call("GET", `/api/runs/${id}`)).body; if (!["queued", "running"].includes(r.status)) return r; await new Promise(r => setTimeout(r, 25)); } throw new Error("timeout"); };

  it("project -> workflow -> three approvals -> exported bundle (CPU-real, 0.25 draft scale)", async () => {
    const c = await call("POST", "/api/creator/projects", { brief: { ...brief, script: claudeScript([45, 45]) }, options: { finalScale: 0.25, previewScale: 0.25, openingSeconds: 2 } });
    expect(c.status).toBe(201); expect(c.body).toMatchObject({ heuristic: false }); const { projectId, workflowId } = c.body;
    const rr = await call("POST", `/api/workflows/${workflowId}/runs`, {}); let run = await wait(rr.body.runId);
    // Approve whichever gate is waiting, always against the hash currently shown. NOTE: approve_look is asked twice today
    // because the executor hashes fresh (undefined-keyed) vs cached (JSON-roundtripped) asset refs differently (see report).
    const approved: string[] = [];
    for (let i = 0; i < 8 && run.status === "waiting_approval"; i++) {
      const w = run.nodes.find((n: any) => n.status === "waiting_approval"); approved.push(w.nodeId);
      const ok = await call("POST", `/api/runs/${run.id}/approve`, { nodeId: w.nodeId, artifactHash: w.artifactHash, decision: "approve", actor: "owner" }); expect(ok.status).toBe(202); run = await wait(ok.body.continuedRunId);
    }
    expect([...new Set(approved)]).toEqual(["approve_script", "approve_look", "approve_preview", "approve_export"]);
    expect(run.status).toBe("succeeded"); const exp = run.nodes.find((n: any) => n.nodeId === "export"); expect(exp.status).toBe("succeeded");
    const proj = (await call("GET", `/api/creator/projects/${projectId}`)).body;
    expect(proj.latestRun.id).toBe(run.id); expect(proj.workflow.id).toBe(workflowId); expect(proj.customized).toBe(false);
    expect(proj.artifacts.some((a: any) => a.nodeId === "final_mux" && a.asset.mime === "video/mp4")).toBe(true);
    const qa = (await call("GET", `/api/runs/${run.id}/nodes/qa`)).body; expect(qa.outputs.report.status).not.toBe("fail");
    const fin = (await call("GET", `/api/runs/${run.id}/nodes/final_render`)).body; expect(fin.status === "succeeded" || fin.status === "cached").toBe(true);
  }, 120000);

  it("customized graphs are flagged, persisted, and never overwritten by the wizard", async () => {
    const c = (await call("POST", "/api/creator/projects", brief)).body; expect(c.heuristic).toBe(true);
    // layout-only edit keeps it non-customized and wizard re-compile still allowed
    let wf = (await call("GET", `/api/workflows/${c.workflowId}`)).body; const moved = wf.nodes.map((n: any) => ({ ...n, position: { x: n.position.x + 5, y: n.position.y } }));
    let p = await call("PATCH", `/api/workflows/${c.workflowId}`, { expectedRevision: 1, nodes: moved }); expect(p.status).toBe(200); expect(p.body.workflow.customized).toBeFalsy();
    const w2 = await call("PATCH", `/api/creator/projects/${c.projectId}`, { brief: { ...brief, title: "Renamed" }, expectedRevision: 2 }); expect(w2.status).toBe(200); expect(w2.body.revision).toBe(3);
    // structural edit -> customized (sticky)
    wf = (await call("GET", `/api/workflows/${c.workflowId}`)).body; const edited = wf.nodes.map((n: any) => n.id === "preview_render" ? { ...n, params: { ...n.params, scale: 0.75 } } : n);
    p = await call("PATCH", `/api/workflows/${c.workflowId}`, { expectedRevision: 3, nodes: edited }); expect(p.body.workflow.customized).toBe(true);
    const again = await call("PATCH", `/api/workflows/${c.workflowId}`, { expectedRevision: 4, name: "x", customized: false }); expect(again.body.workflow.customized).toBe(true);
    const blocked = await call("PATCH", `/api/creator/projects/${c.projectId}`, { brief, expectedRevision: 5 }); expect(blocked.status).toBe(409); expect(blocked.body.code).toBe("CUSTOMIZED_WORKFLOW");
    expect((await call("GET", `/api/creator/projects/${c.projectId}`)).body).toMatchObject({ customized: true });
    expect((await call("GET", `/api/workflows/${c.workflowId}`)).body.nodes.find((n: any) => n.id === "preview_render").params.scale).toBe(0.75);
  });
  it("invalid brief -> 422, missing project -> 404", async () => {
    expect((await call("POST", "/api/creator/projects", { ...brief, durationSeconds: 20 })).status).toBe(422); expect((await call("GET", "/api/creator/projects/proj_x")).status).toBe(404);
  });
});

import { fitScriptToSeconds } from "../src/creator/template.js";
import { narrationFit } from "../web/src/narration.js";
describe("narration overrun estimate", () => {
  it("flags narration longer than its scene and suggests a length that fits", () => {
    const t = "word ".repeat(30).trim(); // 30 words @150wpm = 12s + pad
    const f = narrationFit(t, 3, 150); expect(f.over).toBe(true); expect(f.needSec).toBeCloseTo(12.3, 1); expect(f.suggestSec).toBeGreaterThanOrEqual(f.needSec); expect(narrationFit(t, f.suggestSec, 150).over).toBe(false);
    expect(narrationFit("Here is why it matters.", 3, 150).over).toBe(false); expect(narrationFit("  ", 3, 150).over).toBe(false);
  });
});

describe("recorded voice import (template)", () => {
  it("uses voice.import, aligns only the final branch, and requires a file", () => {
    const wf = compileCreatorWorkflow({ ...brief, voice: { engine: "import", file: "voice/rec_ab12.wav" } }); expect(validateWorkflow(wf).issues.filter(i => i.level === "error")).toEqual([]);
    expect(wf.meta.voice).toBe("import"); for (const n of ["preview_voice", "final_voice"]) expect(wf.nodes.find(x => x.id === n)).toMatchObject({ type: "voice.import", params: { file: "voice/rec_ab12.wav" } });
    expect(wf.nodes.some(n => n.id === "preview_align")).toBe(false); expect(edgesTo(wf, "preview_render", "timeline")).toEqual(["opening"]); expect(edgesTo(wf, "final_render", "timeline")).toEqual(["final_align"]);
    expect(edgesTo(wf, "final_align", "voice")).toEqual(["final_voice"]); expect(edgesTo(wf, "final_voice", "timeline")).toEqual([]);
    expect(edgesTo(wf, "final_render", "gate")).toEqual(["approve_look", "approve_preview", "approve_script"]);
    expect(() => compileCreatorWorkflow({ ...brief, voice: { engine: "import" } })).toThrow(/file/); expect(() => compileCreatorWorkflow({ ...brief, voice: { engine: "import", file: "../../etc/passwd" } })).toThrow();
  });
});

describe("recording length fit", () => {
  it("stretches scenes to the recording length, exact frame sum, min 0.5 s each", () => {
    const sc = heuristicScript({ ...brief, durationSeconds: 15 }); const f = fitScriptToSeconds(sc, 8.88 + 0.5); expect(f.totalFrames).toBe(Math.round(9.38 * 30)); expect(f.scenes.reduce((a, s) => a + s.targetFrames, 0)).toBe(f.totalFrames); expect(f.scenes.every(s => s.targetFrames >= 15)).toBe(true);
    const wf = compileCreatorWorkflow({ ...brief, voice: { engine: "import", file: "voice/rec_ab12.wav", durationSec: 8.88 } }); expect((wf.nodes.find(n => n.id === "script")!.params as any).script.totalFrames).toBe(281); expect(validateWorkflow(wf).ok).toBe(true);
  });
});
