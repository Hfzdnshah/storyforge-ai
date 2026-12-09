import { describe, it, expect, beforeAll, afterAll } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { registerNode } from "../src/runtime/index.js"; import { createServer, type StudioServer } from "../src/api/server.js"; import { RunStore } from "../src/runtime/index.js";
import { zodToJsonSchema } from "../src/api/jsonschema.js"; import { z } from "zod";

const script = (frames: number[]) => ({ projectId: "t", revision: 1, title: "tiny", language: "en", hooks: ["h"], selectedHook: 0, totalFrames: frames.reduce((a, b) => a + b, 0),
  scenes: frames.map((f, i) => ({ id: `s${i + 1}`, order: i, narration: `Scene number ${i + 1} narration here.`, captionText: `Scene ${i + 1} caption`, visualDescription: "v", targetFrames: f, motif: ["run", "resolve"][i] ?? "run" })) });
const N = (id: string, type: string, params: any = {}) => ({ id, type, version: 1, params, position: { x: 0, y: 0 } });
const E = (id: string, f: string, fp: string, t: string, tp: string) => ({ id, from: { nodeId: f, port: fp }, to: { nodeId: t, port: tp } });
/** 3 s fixture: script -> approve_script -> timeline -> render(0.25) -> assemble */
const tiny = (id = "tiny", frames = [45, 45]) => ({ schemaVersion: 1, id, revision: 1, name: "tiny", outputs: [{ nodeId: "asm", port: "video" }],
  nodes: [N("script", "core.script_inline", { script: script(frames) }), N("ap", "review.approve_script"), N("style", "core.style_preset", { styleId: "SF01" }), N("tl", "core.scene_timeline"), N("render", "core.render_scenes", { scale: 0.25 }), N("asm", "core.assemble")],
  edges: [E("e1", "script", "script", "ap", "in"), E("e2", "ap", "pass", "tl", "script"), E("e3", "style", "style", "tl", "style"), E("e4", "tl", "timeline", "render", "timeline"), E("e5", "style", "style", "render", "style"), E("e6", "render", "segments", "asm", "segments")] });

let root: string, S: StudioServer;
const inj = (method: string, url: string, payload?: any, headers: any = {}) => S.app.inject({ method: method as any, url, payload, headers });
const json = async (method: string, url: string, payload?: any) => { const r = await inj(method, url, payload); return { status: r.statusCode, body: r.json() as any, headers: r.headers }; };
async function waitRun(id: string, until: (s: string) => boolean = s => !["queued", "running"].includes(s), ms = 60000) {
  const t0 = Date.now(); for (;;) { const r = (await json("GET", `/api/runs/${id}`)).body; if (until(r.status)) return r; if (Date.now() - t0 > ms) throw new Error("timeout waiting run " + id + " " + r.status); await new Promise(r => setTimeout(r, 25)); }
}
beforeAll(async () => { root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-api-")); S = await createServer({ dataRoot: root, projectRoot: process.cwd() }); });
afterAll(async () => { await S.close(); });

describe("system routes", () => {
  it("health, styles, node-types with JSON schema and unavailable reasons", async () => {
    expect((await json("GET", "/api/health")).body).toMatchObject({ ok: true });
    expect((await json("GET", "/api/styles")).body.map((s: any) => s.id)).toContain("SF01");
    const nt = (await json("GET", "/api/node-types")).body as any[]; const r = nt.find(n => n.type === "core.render_scenes");
    expect(r.paramsSchema.properties.scale).toMatchObject({ type: "number", minimum: 0.25, maximum: 1, default: 1 }); expect(r.available).toBe(true); expect(r.heavy).toBe(true);
    expect(JSON.stringify(nt)).not.toMatch(/\/home\/|apiKey/i);
  });
  it("zod->json-schema covers enum, array, object, optional", () => {
    const s: any = zodToJsonSchema(z.object({ a: z.enum(["x", "y"]), b: z.array(z.string()).min(1), c: z.number().int().optional() }));
    expect(s.required).toEqual(["a", "b"]); expect(s.properties.a.enum).toEqual(["x", "y"]); expect(s.properties.c.type).toBe("integer");
  });
  it("404 and error shape; foreign Host rejected", async () => {
    const r = await json("GET", "/api/workflows/nope"); expect(r.status).toBe(404); expect(r.body).toMatchObject({ code: "NOT_FOUND" });
    expect((await S.app.inject({ method: "GET", url: "/api/health", headers: { host: "evil.example.com" } })).statusCode).toBe(403);
  });
});

describe("workflow CRUD and import", () => {
  it("create, patch with revision history, stale revision -> 409", async () => {
    const wf = tiny("crud"); expect((await json("POST", "/api/workflows", wf)).status).toBe(201);
    expect((await json("POST", "/api/workflows", wf)).status).toBe(409);
    const p1 = await json("PATCH", "/api/workflows/crud", { expectedRevision: 1, name: "renamed" }); expect(p1.status).toBe(200); expect(p1.body.workflow.revision).toBe(2);
    const stale = await json("PATCH", "/api/workflows/crud", { expectedRevision: 1, name: "late" }); expect(stale.status).toBe(409); expect(stale.body).toMatchObject({ code: "STALE_REVISION", details: { currentRevision: 2 } });
    expect((await json("GET", "/api/workflows/crud?revision=1")).body.name).toBe("tiny");
    expect((await json("GET", "/api/workflows/crud/revisions")).body.map((r: any) => r.revision)).toEqual([2, 1]);
    expect((await json("PATCH", "/api/workflows/crud", { expectedRevision: 2, nodes: "bad" })).status).toBe(422);
    expect((await json("GET", "/api/workflows")).body.some((w: any) => w.id === "crud")).toBe(true);
  });
  it("import rejects a bad graph with node/port-specific issues", async () => {
    const bad: any = tiny("bad"); bad.edges.push(E("x", "style", "style", "asm", "segments")); bad.edges = bad.edges.filter((e: any) => e.id !== "e4");
    const r = await json("POST", "/api/workflows/import", bad); expect(r.status).toBe(422); expect(r.body.code).toBe("VALIDATION");
    const issues = r.body.details.issues as any[];
    expect(issues).toContainEqual(expect.objectContaining({ code: "TYPE_MISMATCH", nodeId: "asm", port: "segments" }));
    expect(issues).toContainEqual(expect.objectContaining({ code: "MISSING_INPUT", nodeId: "render", port: "timeline" }));
    expect((await json("POST", "/api/workflows/import", { ...tiny("u"), evil: 1 })).status).toBe(422);
    expect((await json("GET", "/api/workflows/bad")).status).toBe(404);
  });
  it("import strips secrets and absolute paths; export is clean", async () => {
    const w: any = tiny("imp"); w.nodes.push(N("note", "core.load_script", { file: "/etc/passwd", apiKey: "sk-live-1234567890abcdefgh" }));
    w.nodes[w.nodes.length - 1].params = { file: "/etc/passwd", apiKey: "sk-live-1234567890abcdefgh" };
    const r = await json("POST", "/api/workflows/import", { ...w, nodes: w.nodes.filter((n: any) => n.id !== "note") }); expect(r.status).toBe(201); expect(r.body.workflow.id).not.toBe("imp");
    const w2: any = tiny("imp2"); w2.nodes[3].params = { fps: 30, token: "abc" }; w2.nodes[0].params.script.title = "/Users/bob/secret/dir";
    const r2 = await json("POST", "/api/workflows/import", w2); expect(r2.status).toBe(201);
    expect(r2.body.stripped).toEqual(expect.arrayContaining([expect.objectContaining({ nodeId: "tl", reason: "secret" }), expect.objectContaining({ nodeId: "script", reason: "absolute-path" })]));
    const ex = await json("GET", `/api/workflows/${r2.body.workflow.id}/export`); expect(JSON.stringify(ex.body)).not.toMatch(/token|\/Users\/bob/);
    expect((await json("POST", "/api/workflows", { ...tiny("sec"), nodes: [{ ...N("tl", "core.scene_timeline"), params: { apiKey: "x" } }] })).status).toBe(422);
  });
  it("validate route", async () => { const r = await json("POST", "/api/workflows/crud/validate", {}); expect(r.body.ok).toBe(true); expect(r.body.graphHash).toMatch(/^[0-9a-f]{64}$/); });
});

describe("runs, approvals, assets", () => {
  let wfId = "flow", runId = "", assetSha = "";
  it("approval flow end-to-end with stale-hash rejection", async () => {
    await json("POST", "/api/workflows", tiny(wfId));
    const q = await json("POST", `/api/workflows/${wfId}/runs`, {}); expect(q.status).toBe(202); runId = q.body.runId; expect(runId).toMatch(/^run_/);
    const r1 = await waitRun(runId); expect(r1.status).toBe("waiting_approval");
    const ap = r1.nodes.find((n: any) => n.nodeId === "ap"); expect(ap.status).toBe("waiting_approval"); expect(ap.artifactHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r1.nodes.find((n: any) => n.nodeId === "render").status).toBe("blocked");
    const stale = await json("POST", `/api/runs/${runId}/approve`, { nodeId: "ap", artifactHash: "deadbeefdeadbeef", decision: "approve", actor: "owner" });
    expect(stale.status).toBe(409); expect(stale.body.code).toBe("STALE_APPROVAL"); expect(stale.body.details.currentArtifactHash).toBe(ap.artifactHash);
    expect((await json("POST", `/api/runs/${runId}/approve`, { nodeId: "render", artifactHash: ap.artifactHash, decision: "approve", actor: "o" })).status).toBe(409);
    expect((await json("POST", `/api/runs/${runId}/approve`, { nodeId: "ap", artifactHash: ap.artifactHash, decision: "maybe", actor: "o" })).status).toBe(422);
    const ok = await json("POST", `/api/runs/${runId}/approve`, { nodeId: "ap", artifactHash: ap.artifactHash, decision: "approve", actor: "owner" });
    expect(ok.status).toBe(202); const next = ok.body.continuedRunId; expect(next).not.toBe(runId);
    expect((await json("POST", `/api/runs/${runId}/approve`, { nodeId: "ap", artifactHash: ap.artifactHash, decision: "approve", actor: "owner" })).body.code).toBe("INVALID_TRANSITION");
    const r2 = await waitRun(next); expect(r2.status).toBe("succeeded"); expect(r2.continuedFrom).toBe(runId);
    expect(r2.nodes.find((n: any) => n.nodeId === "script").cacheHit).toBe(true);
    expect((await json("GET", `/api/runs/${runId}`)).body.continuedBy).toBe(next);
    const nd = (await json("GET", `/api/runs/${next}/nodes/asm`)).body; expect(nd.status).toBe("succeeded"); assetSha = nd.outputs.video.sha256; expect(nd.assets[0].mime).toBe("video/mp4");
    const ev = (await json("GET", `/api/runs/${next}/events?after=0`)).body; expect(ev.events.length).toBeGreaterThan(5); expect(ev.events.map((e: any) => e.seq)).toEqual([...ev.events.map((e: any) => e.seq)].sort((a, b) => a - b));
    const mid = ev.events[3].seq; expect((await json("GET", `/api/runs/${next}/events?after=${mid}`)).body.events[0].seq).toBe(mid + 1);
    const sse = await inj("GET", `/api/runs/${next}/stream`); expect(sse.headers["content-type"]).toBe("text/event-stream"); expect(sse.body).toContain("event: end");
    expect((await json("GET", `/api/runs/${next}/nodes/nope`)).status).toBe(404);
  }, 90000);
  it("serves asset with HTTP Range", async () => {
    const full = await inj("GET", `/api/assets/${assetSha}/content`); expect(full.statusCode).toBe(200); expect(full.headers["content-type"]).toBe("video/mp4"); expect(full.headers["accept-ranges"]).toBe("bytes");
    const size = Number(full.headers["content-length"]); expect(full.rawPayload.length).toBe(size);
    const part = await inj("GET", `/api/assets/${assetSha}/content`, undefined, { range: "bytes=0-99" });
    expect(part.statusCode).toBe(206); expect(part.headers["content-range"]).toBe(`bytes 0-99/${size}`); expect(part.rawPayload.equals(full.rawPayload.subarray(0, 100))).toBe(true);
    const suffix = await inj("GET", `/api/assets/${assetSha}/content`, undefined, { range: "bytes=-50" }); expect(suffix.statusCode).toBe(206); expect(suffix.rawPayload.equals(full.rawPayload.subarray(size - 50))).toBe(true);
    const open = await inj("GET", `/api/assets/${assetSha}/content`, undefined, { range: `bytes=${size - 10}-` }); expect(open.rawPayload.length).toBe(10);
    expect((await inj("GET", `/api/assets/${assetSha}/content`, undefined, { range: `bytes=${size + 5}-` })).statusCode).toBe(416);
    expect((await inj("GET", `/api/assets/${assetSha}/content`, undefined, { range: "bytes=abc" })).statusCode).toBe(416);
    expect(Number((await inj("HEAD", `/api/assets/${assetSha}/content`)).headers["content-length"])).toBe(size);
  });
  it("rejects path traversal and unknown assets", async () => {
    for (const bad of ["..%2F..%2Fetc%2Fpasswd", "%2e%2e%2f%2e%2e%2fstoryforge.db", "../../etc/passwd", "ab".repeat(31), "G".repeat(64)]) { const r = await inj("GET", `/api/assets/${bad}/content`); expect([400, 404], bad).toContain(r.statusCode); }
    expect((await inj("GET", `/api/assets/${"0".repeat(64)}/content`)).statusCode).toBe(404);
    expect((await inj("GET", `/api/assets/..%2F..%2Fstoryforge.db`)).statusCode).toBe(404);
  });
  it("final render without gates fails under server policy", async () => {
    const w: any = tiny("nogate"); w.nodes = w.nodes.filter((n: any) => n.id !== "ap"); w.nodes.find((n: any) => n.id === "render").params = { scale: 0.25, final: true };
    w.edges = w.edges.filter((e: any) => !["e1", "e2"].includes(e.id)); w.edges.push(E("e7", "script", "script", "tl", "script"));
    expect((await json("POST", "/api/workflows", w)).status).toBe(201);
    const q = await json("POST", "/api/workflows/nogate/runs", {}); const r = await waitRun(q.body.runId); expect(r.status).toBe("failed");
    expect(r.nodes.find((n: any) => n.nodeId === "render").error).toMatch(/approval gates/);
  }, 30000);
  it("run of invalid/unknown things -> 422/404", async () => {
    expect((await json("POST", "/api/workflows/flow/runs", { targets: ["zzz"] })).status).toBe(422);
    expect((await json("POST", "/api/workflows/missing/runs", {})).status).toBe(404);
    expect((await json("GET", "/api/runs/run_missing")).status).toBe(404);
  });
});

registerNode({ type: "test.slow", version: 1, label: "slow", category: "Test", description: "waits until cancelled (max 20 s)", inputs: [], outputs: [{ key: "out", type: "NUMBER" }], paramsSchema: z.object({}), capabilities: { cpu: true, gpu: false, network: false, paid: false, mutates: false, cacheable: false },
  execute: (ctx) => new Promise((res, rej) => { const t = setTimeout(() => res({ out: 1 }), 20000); ctx.signal.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); }); }) });
describe("cancel", () => {
  it("cancels a queued run and an actively running run (AbortController per owned run)", async () => {
    const wf = { schemaVersion: 1, id: "slow", revision: 1, name: "slow", nodes: [N("a", "test.slow")], edges: [], outputs: [] };
    expect((await json("POST", "/api/workflows", wf)).status).toBe(201);
    const running = (await json("POST", "/api/workflows/slow/runs", {})).body.runId; const queued = (await json("POST", "/api/workflows/slow/runs", {})).body.runId;
    expect((await json("GET", `/api/runs/${queued}`)).body.status).toBe("queued");
    expect((await json("POST", `/api/runs/${queued}/cancel`)).body.status).toBe("cancelled");
    expect((await waitRun(queued)).status).toBe("cancelled");
    const t0 = Date.now(); for (;;) { const n = (await json("GET", `/api/runs/${running}`)).body.nodes?.find((x: any) => x.nodeId === "a"); if (n?.status === "running") break; if (Date.now() - t0 > 10000) throw new Error("never started"); await new Promise(r => setTimeout(r, 10)); }
    expect((await json("POST", `/api/runs/${running}/cancel`)).body.status).toBe("cancelling");
    const done = await waitRun(running); expect(done.status).toBe("cancelled"); expect(done.nodes.find((n: any) => n.nodeId === "a").status).toBe("cancelled");
    expect((await json("POST", `/api/runs/${running}/cancel`)).status).toBe(409);
    expect((await json("POST", `/api/runs/run_missing/cancel`)).status).toBe(404);
    expect(S.queue.depth).toBe(0);
  }, 30000);
});

describe("restart recovery", () => {
  it("marks runs left running as interrupted and re-queues nothing", async () => {
    const r2 = fs.mkdtempSync(path.join(os.tmpdir(), "sf-api-rec-")); const st = new RunStore(r2);
    st.createRun({ id: "run_dead", workflowId: "w", revision: 1, graphHash: "h", graphJson: "{}", targets: [] });
    st.upsertNodeRun({ runId: "run_dead", nodeId: "a", status: "running", attempt: 1 }); st.upsertNodeRun({ runId: "run_dead", nodeId: "b", status: "queued", attempt: 1 });
    const s2 = await createServer({ dataRoot: r2, projectRoot: process.cwd() });
    try {
      expect(s2.recovered).toEqual(["run_dead"]); expect(s2.queue.depth).toBe(0);
      const run = (await s2.app.inject({ method: "GET", url: "/api/runs/run_dead" })).json();
      expect(run.status).toBe("failed"); expect(run.interrupted).toBe(true); expect(run.nodes.map((n: any) => n.error)).toEqual(expect.arrayContaining([expect.stringMatching(/^interrupted:/)]));
      const ev = (await s2.app.inject({ method: "GET", url: "/api/runs/run_dead/events" })).json().events; expect(ev.at(-1).data.state).toBe("interrupted");
    } finally { await s2.close(); }
  });
});
