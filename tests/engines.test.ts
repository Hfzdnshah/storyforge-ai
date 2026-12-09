import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import http from "node:http";
import "../src/nodes/index.js";
import { MockComfy, buildObjectInfo } from "./fixtures/comfy/mock-server.js";
import { txt2imgGraph } from "../src/comfy/defaultGraph.js"; import { validateApiGraph } from "../src/comfy/graph.js"; import { scenePrompt, sceneSeed } from "../src/comfy/sceneStills.js";
import { generateScript, allocateFrames, checkOllamaUrl, OllamaError } from "../src/providers/ollama.js"; import { providerStatuses } from "../src/providers/status.js"; import { Settings, loadSettings, saveSettings } from "../src/providers/settings.js";
import { createServer, type StudioServer } from "../src/api/server.js";

const OPTS = { checkpoint: "mock_sdxl_base.safetensors", width: 576, height: 1024, steps: 4, cfg: 7, sampler: "euler", scheduler: "normal" };
let comfy: MockComfy | undefined; let ollama: http.Server | undefined;
afterEach(async () => { await comfy?.stop().catch(() => {}); comfy = undefined; await new Promise<void>(r => ollama ? ollama.close(() => r()) : r()); ollama = undefined; });

/** Tiny Ollama stand-in: replies are queued per test. */
async function mockOllama(models: string[], replies: Array<{ status?: number; content?: string }>) {
  const seen: any[] = [];
  ollama = http.createServer((q, r) => {
    if (q.url === "/api/tags") { r.setHeader("content-type", "application/json"); return void r.end(JSON.stringify({ models: models.map(name => ({ name })) })); }
    if (q.url === "/api/version") return void r.end(JSON.stringify({ version: "0.0-mock" }));
    let b = ""; q.on("data", d => (b += d)); q.on("end", () => { seen.push(JSON.parse(b || "{}")); const x = replies.shift() ?? { status: 500 }; r.statusCode = x.status ?? 200; r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ message: { content: x.content ?? "" } })); });
  });
  await new Promise<void>(r => ollama!.listen(0, "127.0.0.1", r)); return { url: `http://127.0.0.1:${(ollama.address() as any).port}`, seen };
}
const goodDraft = JSON.stringify({ hooks: ["h"], scenes: ["A fox wakes.", "It sees a light in the dark forest.", "It follows the light.", "The light is a lantern.", "The fox keeps it and smiles."].map(n => ({ narration: n, captionText: n.slice(0, 20), visualDescription: `a fox, ${n}` })) });

describe("free default ComfyUI graph", () => {
  it("uses core nodes only, so nothing is blocked as custom or paid", () => {
    const { graph, mappings } = txt2imgGraph(OPTS); const v = validateApiGraph(graph, buildObjectInfo(["mock_sdxl_base.safetensors"]), {});
    expect(v.ok).toBe(true); expect(Object.values(graph).map(n => n.class_type).sort()).toEqual(["CLIPTextEncode", "CLIPTextEncode", "CheckpointLoaderSimple", "EmptyLatentImage", "KSampler", "SaveImage", "VAEDecode"]);
    expect(mappings.outputNodeIds).toEqual(["9"]);
  });
  it("reports a missing model instead of failing later", () => { const v = validateApiGraph(txt2imgGraph({ ...OPTS, checkpoint: "nope.safetensors" }).graph, buildObjectInfo(["mock_sdxl_base.safetensors"]), {}); expect(v.ok).toBe(false); });
});

describe("scene prompts and seeds", () => {
  const style = { name: "Lantern Fables", description: "warm", imagePrompt: "warm storybook" };
  it("falls back to narration for offline placeholder descriptions and adds the recurring character", () => {
    expect(scenePrompt(style, { visualDescription: "heuristic placeholder (run), procedural vector scene", narration: "A fox runs." }, "a small red fox")).toBe("warm storybook, a small red fox, A fox runs., vertical composition, no text");
    expect(scenePrompt(style, { visualDescription: "fox at dusk", narration: "x" }, "")).toContain("fox at dusk");
  });
  it("seed depends on scene id and variant, never on position", () => {
    expect(sceneSeed(0, "s2", 0)).toBe(sceneSeed(0, "s2", 0)); expect(sceneSeed(0, "s2", 1)).not.toBe(sceneSeed(0, "s2", 0)); expect(sceneSeed(0, "s1")).not.toBe(sceneSeed(0, "s2"));
  });
});

describe("Ollama script engine", () => {
  it("turns model JSON into a valid Script whose frames sum to the video length", async () => {
    const o = await mockOllama(["llama3.2"], [{ content: goodDraft }]);
    const s = await generateScript({ url: o.url, model: "llama3.2", title: "Fox", idea: "a fox finds a lantern", language: "en", durationSeconds: 15 });
    expect(s.scenes).toHaveLength(5); expect(s.totalFrames).toBe(450); expect(s.scenes.reduce((a, x) => a + x.targetFrames, 0)).toBe(450); expect(s.scenes.every(x => x.targetFrames >= 30)).toBe(true);
    expect(o.seen[0].format).toBe("json"); expect(o.seen[0].stream).toBe(false);
  });
  it("retries once on malformed output, then fails explicitly (no silent fallback)", async () => {
    const o = await mockOllama(["m"], [{ content: "not json" }, { content: goodDraft }]); expect((await generateScript({ url: o.url, model: "m", title: "t", idea: "i", language: "ms", durationSeconds: 15 })).scenes).toHaveLength(5); expect(o.seen).toHaveLength(2);
    await new Promise<void>(r => ollama!.close(() => r()));
    const o2 = await mockOllama(["m"], [{ content: "x" }, { content: "{}" }]); await expect(generateScript({ url: o2.url, model: "m", title: "t", idea: "i", language: "en", durationSeconds: 15 })).rejects.toMatchObject({ code: "BAD_OUTPUT" });
  });
  it("explains a missing model and refuses non-local hosts", async () => {
    const o = await mockOllama([], [{ status: 404 }]); await expect(generateScript({ url: o.url, model: "ghost", title: "t", idea: "i", language: "en", durationSeconds: 15 })).rejects.toMatchObject({ code: "NO_MODEL", message: expect.stringContaining("ollama pull ghost") });
    expect(() => checkOllamaUrl("http://8.8.8.8:11434", [])).toThrow(OllamaError); expect(() => checkOllamaUrl("http://example.com", ["example.com"])).not.toThrow();
  });
  it("allocateFrames always sums exactly", () => { for (const t of [450, 900, 1800]) expect(allocateFrames(["a b c", "d", "e f g h i j k l m n", "o p"], t).reduce((a, b) => a + b, 0)).toBe(t); });
});

describe("provider status and settings", () => {
  it("reports each engine's state, free, with next-step hints; unreachable engines never throw", async () => {
    comfy = await new MockComfy({ stepMs: 5 }).start(); const o = await mockOllama(["llama3.2"], []);
    const st = Settings.parse({ comfy: { url: comfy.url }, ollama: { url: o.url } }); const all = await providerStatuses(st); const by = Object.fromEntries(all.map(p => [p.id, p]));
    expect(by.comfyui).toMatchObject({ state: "ready", free: true, models: ["mock_sdxl_base.safetensors"] }); expect(by.comfyui.capabilities.paidApiNodes).toBe("blocked"); expect(by.ollama).toMatchObject({ state: "ready", models: ["llama3.2"] });
    const down = await providerStatuses(Settings.parse({ comfy: { url: "http://127.0.0.1:9" }, ollama: { url: "http://127.0.0.1:9" } }), { probeTimeoutMs: 500 });
    expect(down.find(p => p.id === "comfyui")).toMatchObject({ state: "unavailable" }); expect(down.find(p => p.id === "ollama")!.hint).toMatch(/offline draft/);
  });
  it("persists addresses only and rejects unknown keys (no place for secrets)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-set-")); expect(loadSettings(root).comfy.url).toBe("http://127.0.0.1:8188");
    saveSettings(root, { comfy: { url: "http://127.0.0.1:9000", model: "m" } }); expect(loadSettings(root).comfy).toMatchObject({ url: "http://127.0.0.1:9000", model: "m" });
    expect(() => saveSettings(root, { comfy: { url: "http://127.0.0.1:9000" }, apiKey: "x" })).toThrow();
  });
});

describe("Creator with local AI visuals (end to end against mock ComfyUI)", () => {
  let S: StudioServer;
  beforeAll(async () => { S = await createServer({ dataRoot: fs.mkdtempSync(path.join(os.tmpdir(), "sf-ai-")), projectRoot: process.cwd() }); });
  afterAll(async () => { await S.close(); });
  const call = async (method: string, url: string, payload?: any) => { const r = await S.app.inject({ method: method as any, url, payload }); return { status: r.statusCode, body: r.json() as any }; };
  const wait = async (id: string) => { for (let i = 0; i < 4000; i++) { const r = (await call("GET", `/api/runs/${id}`)).body; if (!["queued", "running"].includes(r.status)) return r; await new Promise(r => setTimeout(r, 25)); } throw new Error("timeout"); };
  const script = (n: number) => ({ projectId: "c", revision: 1, title: "t", language: "en", hooks: ["h"], selectedHook: 0, totalFrames: 45 * n, scenes: Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}`, order: i, narration: `Line ${i + 1}.`, captionText: `Line ${i + 1}`, visualDescription: `a fox, step ${i + 1}`, targetFrames: 45 })) });
  const approveNext = async (runId: string) => { const r = await wait(runId); expect(r.status).toBe("waiting_approval"); const pend = (await call("GET", `/api/runs/${runId}`)).body.nodes.find((n: any) => n.status === "waiting_approval");
    const ok = await call("POST", `/api/runs/${runId}/approve`, { nodeId: pend.nodeId, artifactHash: pend.artifactHash, decision: "approve", actor: "owner" }); expect(ok.status).toBe(202); return { gate: pend.nodeId as string, next: ok.body.continuedRunId as string }; };

  it("needs a model, generates one image per scene, and regenerating one scene calls ComfyUI exactly once more", async () => {
    comfy = await new MockComfy({ stepMs: 5 }).start();
    expect((await call("PUT", "/api/providers/settings", { comfy: { url: comfy.url } })).status).toBe(200);
    expect((await call("POST", "/api/creator/projects", { brief: { title: "T", idea: "I", language: "en", durationSeconds: 15, styleId: "SF01", script: script(3), visuals: { engine: "comfyui" } } })).status).toBe(422);
    const c = await call("POST", "/api/creator/projects", { brief: { title: "T", idea: "I", language: "en", durationSeconds: 15, styleId: "SF01", script: script(3), visuals: { engine: "comfyui", model: "mock_sdxl_base.safetensors", characterPrompt: "a small red fox" } }, options: { finalScale: 0.25, previewScale: 0.25, openingSeconds: 2 } });
    expect(c.status).toBe(201); const { projectId, workflowId } = c.body; const run1 = (await call("POST", `/api/workflows/${workflowId}/runs`, { revision: 1 })).body.runId;
    const g1 = await approveNext(run1); expect(g1.gate).toBe("approve_script"); const look = await approveNext(g1.next); expect(look.gate).toBe("approve_look");
    expect(comfy.count("POST", "/prompt")).toBe(3);
    const prompts = comfy.requests.filter(r => r.method === "POST" && r.path === "/prompt").map(r => JSON.parse(r.body!).prompt["6"].inputs.text as string); expect(prompts[0]).toContain("a small red fox"); expect(prompts[1]).toContain("a fox, step 2");

    expect((await call("POST", `/api/creator/projects/${projectId}/scenes`, { expectedRevision: 1, ops: [{ op: "regenerate", id: "s2" }] })).status).toBe(200);
    const run2 = (await call("POST", `/api/workflows/${workflowId}/runs`, { revision: 2 })).body.runId; const g2 = await approveNext(run2); const look2 = await approveNext(g2.next);
    expect(look2.gate).toBe("approve_look"); expect(comfy.count("POST", "/prompt")).toBe(4);
  }, 120000);

  it("per-scene retry: a transient ComfyUI failure retries only that scene; a persistent one fails naming the scene", async () => {
    const mk = async (o: any, id: string) => { comfy = await new MockComfy({ stepMs: 5, ...o }).start(); await call("PUT", "/api/providers/settings", { comfy: { url: comfy.url } });
      const c = await call("POST", "/api/creator/projects", { brief: { title: id, idea: "I", language: "en", durationSeconds: 15, styleId: "SF01", script: script(3), visuals: { engine: "comfyui", model: "mock_sdxl_base.safetensors", characterPrompt: `fox ${id}` } }, options: { finalScale: 0.25, previewScale: 0.25, openingSeconds: 2 } });
      const run = (await call("POST", `/api/workflows/${c.body.workflowId}/runs`, { revision: 1 })).body.runId; const g = await approveNext(run); return g.next; };
    const next = await mk({ failFirstJobs: 1 }, "retry-ok"); const look = await wait(next); expect(look.status).toBe("waiting_approval");
    expect(comfy!.count("POST", "/prompt")).toBe(4); // scene 1 twice, scenes 2 and 3 once
    const stills = (await call("GET", `/api/runs/${next}/nodes/scene_stills`)).body; expect(JSON.stringify(stills)).toMatch(/retrying this scene only/);
    await comfy!.stop(); comfy = undefined;
    const next2 = await mk({ failExecution: "error" }, "retry-fail"); const failed = await wait(next2); expect(failed.status).toBe("failed");
    expect(JSON.stringify(failed)).toMatch(/scene s1: /); expect(comfy!.count("POST", "/prompt")).toBe(2); // two attempts at scene 1, never scene 2
  }, 120000);

  it("local AI script: failure is explicit and creates no project", async () => {
    const o = await mockOllama(["m"], [{ content: "nope" }, { content: "nope" }]); await call("PUT", "/api/providers/settings", { ollama: { url: o.url, model: "m" } });
    const before = (await call("GET", "/api/workflows")).body.length;
    const r = await call("POST", "/api/creator/projects", { scriptEngine: "ollama", brief: { title: "T", idea: "I", language: "en", durationSeconds: 15, styleId: "SF01" } });
    expect(r.status).toBe(502); expect(r.body.code).toBe("SCRIPT_ENGINE_FAILED"); expect((await call("GET", "/api/workflows")).body.length).toBe(before);
  });
  it("local AI script success is labelled with the model", async () => {
    const o = await mockOllama(["m"], [{ content: goodDraft }]); await call("PUT", "/api/providers/settings", { ollama: { url: o.url, model: "m" } });
    const r = await call("POST", "/api/creator/projects", { scriptEngine: "ollama", brief: { title: "T", idea: "I", language: "en", durationSeconds: 15, styleId: "SF01" } });
    expect(r.status).toBe(201); expect(r.body.heuristic).toBe(false); const p = (await call("GET", `/api/creator/projects/${r.body.projectId}`)).body; expect(p.workflow.meta.scriptSource).toBe("ollama:m");
    expect(p.workflow.nodes.find((n: any) => n.id === "script").label).toContain("local AI");
  });
});
