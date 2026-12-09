import { describe, it, expect, beforeAll, afterAll } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import "../src/nodes/index.js";
import { compileCreatorWorkflow } from "../src/creator/template.js"; import { applySceneOps, SceneEditError } from "../src/creator/edit.js";
import { buildTimeline } from "../src/nodes/timeline.js"; import { validateWorkflow, graphHash } from "../src/runtime/index.js";
import { createServer, type StudioServer } from "../src/api/server.js";

const brief = { title: "Edits", idea: "A fox edits its story", language: "en" as const, durationSeconds: 15 as const, styleId: "SF01" };
const script = (frames: number[]) => ({ projectId: "c", revision: 1, title: "t", language: "en", hooks: ["h"], selectedHook: 0, totalFrames: frames.reduce((a, b) => a + b, 0),
  scenes: frames.map((f, i) => ({ id: `s${i + 1}`, order: i, narration: `Line ${i + 1} of the story.`, captionText: `Line ${i + 1}`, visualDescription: "v", targetFrames: f })) });
const sc = (wf: any) => wf.nodes.find((n: any) => n.id === "script").params.script;

describe("applySceneOps (pure)", () => {
  const wf = () => compileCreatorWorkflow({ ...brief, script: script([60, 60, 60]) });
  it("keeps totalFrames = sum, renumbers order and updates meta duration", () => {
    const e = applySceneOps(wf(), [{ op: "trim", id: "s2", targetFrames: 30 }, { op: "reorder", ids: ["s3", "s1", "s2"] }]);
    expect(sc(e).scenes.map((s: any) => [s.id, s.order, s.targetFrames])).toEqual([["s3", 0, 60], ["s1", 1, 60], ["s2", 2, 30]]);
    expect(sc(e).totalFrames).toBe(150); expect((e as any).meta.durationSeconds).toBe(5); expect(validateWorkflow(e).ok).toBe(true);
  });
  it("changes only the script node; other nodes and edges are untouched", () => {
    const before = wf(), e = applySceneOps(before, [{ op: "update", id: "s1", narration: "New words." }]);
    expect(e.edges).toEqual(before.edges); expect(e.nodes.filter(n => n.id !== "script")).toEqual(before.nodes.filter(n => n.id !== "script"));
    expect(graphHash(e)).not.toBe(graphHash(before));
  });
  it("delete / reorder / unknown-scene errors are explicit", () => {
    expect(() => applySceneOps(wf(), [{ op: "reorder", ids: ["s1", "s2"] }])).toThrow(SceneEditError);
    expect(() => applySceneOps(wf(), [{ op: "trim", id: "nope", targetFrames: 30 }])).toThrow(/no scene/);
    const one = compileCreatorWorkflow({ ...brief, script: script([60]) }); expect(() => applySceneOps(one, [{ op: "delete", id: "s1" }])).toThrow(/at least one/);
    expect(sc(applySceneOps(wf(), [{ op: "delete", id: "s2" }])).totalFrames).toBe(120);
  });
  it("audio sets volume on every ambient bed", () => {
    const e = applySceneOps(wf(), [{ op: "audio", volume: 0.1 }]); expect(e.nodes.filter(n => n.type === "core.ambient_bed").map(n => n.params.volume)).toEqual([0.1, 0.1]);
  });
  it("regenerate re-seeds only that scene; untouched scenes keep identical seeds", () => {
    const base = buildTimeline(sc(wf()), { fps: 30, width: 1080, height: 1920, seed: 0 }), r = buildTimeline(sc(applySceneOps(wf(), [{ op: "regenerate", id: "s2" }])), { fps: 30, width: 1080, height: 1920, seed: 0 });
    expect(r.scenes.map((s, i) => s.seed === base.scenes[i].seed)).toEqual([true, false, true]);
  });
});

describe("scene edit API", () => {
  let S: StudioServer;
  beforeAll(async () => { S = await createServer({ dataRoot: fs.mkdtempSync(path.join(os.tmpdir(), "sf-edit-")), projectRoot: process.cwd() }); });
  afterAll(async () => { await S.close(); });
  const call = async (method: string, url: string, payload?: any) => { const r = await S.app.inject({ method: method as any, url, payload }); return { status: r.statusCode, body: r.json() as any }; };
  const wait = async (id: string) => { for (let i = 0; i < 4000; i++) { const r = (await call("GET", `/api/runs/${id}`)).body; if (!["queued", "running"].includes(r.status)) return r; await new Promise(r => setTimeout(r, 25)); } throw new Error("timeout"); };

  it("edit bumps revision, stays un-customized, rejects stale revision, and invalidates an open approval", async () => {
    const c = await call("POST", "/api/creator/projects", { brief: { ...brief, script: script([45, 45]) }, options: { finalScale: 0.25, previewScale: 0.25, openingSeconds: 2 } });
    const { projectId, workflowId } = c.body;
    const run = (await call("POST", `/api/workflows/${workflowId}/runs`, { revision: 1 })).body; const r1 = await wait(run.runId);
    expect(r1.status).toBe("waiting_approval"); const pend = (await call("GET", `/api/creator/projects/${projectId}`)).body.pendingApprovals[0];

    const ok = await call("POST", `/api/creator/projects/${projectId}/scenes`, { expectedRevision: 1, ops: [{ op: "update", id: "s1", narration: "Edited narration." }, { op: "trim", id: "s2", targetFrames: 30 }] });
    expect(ok.status).toBe(200); expect(ok.body.revision).toBe(2);
    const got = (await call("GET", `/api/creator/projects/${projectId}`)).body; expect(got.customized).toBe(false); expect(sc(got.workflow).totalFrames).toBe(75);
    expect((await call("POST", `/api/creator/projects/${projectId}/scenes`, { expectedRevision: 1, ops: [{ op: "audio", volume: 0.2 }] })).body.code).toBe("STALE_REVISION");
    expect((await call("POST", `/api/creator/projects/${projectId}/scenes`, { expectedRevision: 2, ops: [{ op: "trim", id: "s1", targetFrames: 3 }] })).status).toBe(422);

    // the approval opened on revision 1 must no longer be accepted
    const late = await call("POST", `/api/runs/${run.runId}/approve`, { nodeId: pend.nodeId, artifactHash: pend.artifactHash, decision: "approve", actor: "owner" });
    expect(late.status).toBe(409); expect(late.body.code).toBe("STALE_APPROVAL");
  }, 60000);

  it("refuses scene edits when the script node was replaced in Node Studio", async () => {
    const c = await call("POST", "/api/creator/projects", { brief: { ...brief, script: script([45, 45]) } });
    const wf = (await call("GET", `/api/workflows/${c.body.workflowId}`)).body;
    await call("PATCH", `/api/workflows/${c.body.workflowId}`, { expectedRevision: 1, nodes: wf.nodes.filter((n: any) => n.id !== "script"), edges: wf.edges.filter((e: any) => e.from.nodeId !== "script") });
    const r = await call("POST", `/api/creator/projects/${c.body.projectId}/scenes`, { expectedRevision: 2, ops: [{ op: "audio", volume: 0.2 }] });
    expect(r.status).toBe(409); expect(r.body.code).toBe("CUSTOMIZED_WORKFLOW");
  });
});
