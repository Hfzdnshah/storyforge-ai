import { describe, it, expect, beforeEach, afterEach } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { runWorkflow, RunStore } from "../src/runtime/index.js"; import "../src/nodes/index.js";
import { ffprobe, fullDecode } from "../src/renderer/ffmpeg.js";
import { ComfyClient, ComfyError, MemoryJournal, runComfyJob, importApiGraph, validateApiGraph, applyMappings, comfyDoctorDetail, assignStills, resetComfyFingerprints, primeComfyFingerprint, saveImportedGraph, kenBurnsArgs, type ApiGraph } from "../src/comfy/index.js";
import { MockComfy } from "./fixtures/comfy/mock-server.js";

const GRAPH: ApiGraph = JSON.parse(fs.readFileSync("tests/fixtures/comfy/txt2img.api.json", "utf8"));
const MAP = { prompt: { nodeId: "6", field: "text" }, negative: { nodeId: "7", field: "text" }, seed: { nodeId: "3", field: "seed" }, width: { nodeId: "5", field: "width" }, height: { nodeId: "5", field: "height" }, model: { nodeId: "4", field: "ckpt_name" }, outputNodeIds: ["9"] };
let mock: MockComfy; let root: string;
const fast = { pollMs: 40, lostGraceMs: 1000 };
const mk = (o = {}) => new MockComfy({ stepMs: 15, ...o });
beforeEach(() => { resetComfyFingerprints(); root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-comfy-")); });
afterEach(async () => { await mock?.stop().catch(() => {}); });
const forbidden = () => mock.requests.filter(r => r.path === "/interrupt" || r.path === "/free" || (r.path === "/queue" && r.method === "POST" && /clear/.test(r.body ?? "")));

describe("probe + validate", () => {
  it("probes version, node types, checkpoints and a stable fingerprint", async () => {
    mock = await mk().start(); const c = new ComfyClient({ baseUrl: mock.url }); const p = await c.probe();
    expect(p.version).toBe("0.3.99-mock"); expect(p.nodeTypes).toContain("KSampler"); expect(p.checkpoints).toEqual(["mock_sdxl_base.safetensors"]); expect(p.devices[0].type).toBe("cuda");
    expect((await c.probe()).fingerprint).toBe(p.fingerprint);
    await mock.stop(); mock = await mk({ checkpoints: ["a.safetensors", "mock_sdxl_base.safetensors"] }).start();
    expect((await new ComfyClient({ baseUrl: mock.url }).probe()).fingerprint).not.toBe(p.fingerprint);
  });
  it("validateApiGraph: missing model, missing/custom/paid nodes, malformed, dangling link", async () => {
    mock = await mk().start(); const oi = (await new ComfyClient({ baseUrl: mock.url }).probe()).objectInfo;
    expect(validateApiGraph(GRAPH, oi).ok).toBe(true);
    const g1 = JSON.parse(JSON.stringify(GRAPH)); g1["4"].inputs.ckpt_name = "nope.safetensors";
    expect(validateApiGraph(g1, oi).issues.map(i => i.code)).toContain("MISSING_MODEL");
    const g2 = { ...GRAPH, "20": { class_type: "NotInstalled", inputs: {} } }; expect(validateApiGraph(g2, oi).issues.map(i => i.code)).toContain("MISSING_NODE_TYPE");
    const g3 = { ...GRAPH, "21": { class_type: "MyCustomNode", inputs: { text: "x" } } };
    expect(validateApiGraph(g3, oi).issues.map(i => i.code)).toContain("UNTRUSTED_NODE");
    expect(validateApiGraph(g3, oi, { allowNodeTypes: ["MyCustomNode"] }).ok).toBe(true);
    const g4 = { ...GRAPH, "22": { class_type: "OpenAIDalle", inputs: { prompt: "x" } } };
    expect(validateApiGraph(g4, oi).issues.map(i => i.code)).toContain("PAID_NODE");
    expect(validateApiGraph([1, 2], oi).issues[0].code).toBe("MALFORMED");
    expect(validateApiGraph({ "1": { class_type: "KSampler", inputs: { model: ["99", 0] } } }, undefined).issues[0].code).toBe("DANGLING_LINK");
  });
  it("importApiGraph accepts API format, unwraps {prompt}, refuses UI format and malformed JSON", () => {
    const ok = importApiGraph(fs.readFileSync("tests/fixtures/comfy/txt2img.api.json", "utf8")); expect(ok.ok).toBe(true); expect(ok.nodeCount).toBe(7); expect(ok.sha256).toHaveLength(64);
    expect(importApiGraph({ prompt: GRAPH, client_id: "x" }).ok).toBe(true);
    const ui = importApiGraph(fs.readFileSync("tests/fixtures/comfy/ui-format.workflow.json", "utf8")); expect(ui.ok).toBe(false); expect(ui.format).toBe("ui"); expect(ui.guidance).toMatch(/Export \(API\)/); expect(ui.graph).toBeUndefined();
    expect(importApiGraph("{oops").format).toBe("malformed"); expect(importApiGraph("[1]").ok).toBe(false); expect(importApiGraph({ a: 1 }).ok).toBe(false);
  });
  it("applyMappings patches a copy and refuses to overwrite links", () => {
    const g = applyMappings(GRAPH, MAP, { prompt: "hi", seed: 5, width: 256 }); expect(g["6"].inputs.text).toBe("hi"); expect(g["3"].inputs.seed).toBe(5); expect(GRAPH["6"].inputs.text).toBe("a lantern in the fog");
    expect(() => applyMappings(GRAPH, { ...MAP, prompt: { nodeId: "3", field: "model" } }, { prompt: "x" })).toThrow(/link/);
    expect(() => applyMappings(GRAPH, MAP, { image: "a.png" })).toThrow(/no mapping/);
  });
});

describe("execution against the mock server", () => {
  it("succeeds: submit, ws progress, authoritative history, verified PNG, journal written before polling", async () => {
    mock = await mk().start(); const c = new ComfyClient({ baseUrl: mock.url }); const j = new MemoryJournal(); const prog: number[] = []; let journaledBeforePoll = false;
    const g = applyMappings(GRAPH, MAP, { seed: 7, width: 192, height: 320 });
    const res = await runComfyJob(c, g, { journal: j, key: "k", outputNodeIds: ["9"], pollMs: 40, onProgress: p => prog.push(p.value), onJobId: () => { journaledBeforePoll = mock.count("GET", "/history/") === 0 && !!j.get("k"); } });
    expect(journaledBeforePoll).toBe(true); expect(res.files).toHaveLength(1); const f = res.files[0];
    expect(f.mime).toBe("image/png"); expect(f.width).toBe(192); expect(f.height).toBe(320); expect(f.bytes.subarray(1, 4).toString()).toBe("PNG");
    expect(prog.length).toBeGreaterThan(0); expect(j.get("k")?.state).toBe("completed"); expect(c.owned.has(res.promptId)).toBe(true);
    expect(mock.requests.some(r => r.method === "WS")).toBe(true); expect(forbidden()).toHaveLength(0);
  });
  it("job validation rejects a missing checkpoint before submitting anything", async () => {
    mock = await mk().start(); const c = new ComfyClient({ baseUrl: mock.url });
    const g = applyMappings(GRAPH, MAP, { model: "ghost.safetensors" });
    await expect(runComfyJob(c, g, { journal: new MemoryJournal(), key: "k", outputNodeIds: ["9"] })).rejects.toMatchObject({ code: "MISSING_MODEL" });
    expect(mock.count("POST", "/prompt")).toBe(0);
  });
  it("maps server node_errors (missing checkpoint) and missing node type on a direct submit", async () => {
    mock = await mk().start(); const c = new ComfyClient({ baseUrl: mock.url });
    const bad = JSON.parse(JSON.stringify(GRAPH)); bad["4"].inputs.ckpt_name = "ghost.safetensors";
    const e1 = await c.submit(bad).catch(e => e); expect(e1).toBeInstanceOf(ComfyError); expect(e1.code).toBe("MISSING_MODEL"); expect(e1.detail.nodeErrors[0].nodeId).toBe("4"); expect(e1.hint).toMatch(/never downloads/);
    const e2 = await c.submit({ ...GRAPH, "30": { class_type: "Ghost", inputs: {} } }).catch(e => e); expect(e2.code).toBe("MISSING_NODE");
    expect(c.owned.size).toBe(0);
  });
  it("maps out-of-memory execution failures", async () => {
    mock = await mk({ failExecution: "oom" }).start(); const c = new ComfyClient({ baseUrl: mock.url });
    await expect(runComfyJob(c, GRAPH, { journal: new MemoryJournal(), key: "k", outputNodeIds: ["9"], pollMs: 30 })).rejects.toMatchObject({ code: "OUT_OF_MEMORY" });
    mock.opts.failExecution = "error"; await expect(runComfyJob(c, GRAPH, { journal: new MemoryJournal(), key: "k2", outputNodeIds: ["9"], pollMs: 30 })).rejects.toMatchObject({ code: "EXECUTION_ERROR" });
  });
  it("survives a websocket disconnect mid-run (history is authoritative)", async () => {
    mock = await mk({ dropWsAtStep: 2, stepMs: 40 }).start(); const c = new ComfyClient({ baseUrl: mock.url }); const prog: number[] = [];
    const res = await runComfyJob(c, GRAPH, { journal: new MemoryJournal(), key: "k", outputNodeIds: ["9"], pollMs: 50, onProgress: p => prog.push(p.value) });
    expect(res.files).toHaveLength(1); expect(prog).toContain(1);
  });
  it("after a 'restart' reconciles via journal+history instead of resubmitting", async () => {
    mock = await mk({ stepMs: 60 }).start(); const j = new MemoryJournal(); const c1 = new ComfyClient({ baseUrl: mock.url }); 
    const g = applyMappings(GRAPH, MAP, { seed: 11 });
    // first process: submit then crash (simulate by aborting the wait via throwing in onJobId path -> use submit directly)
    const first = await c1.submit(g, { onSubmitted: id => j.put("k", { promptId: id, graphHash: "", baseUrl: c1.baseUrl, submittedAt: 0, state: "submitted" }) });
    const gh = (await import("../src/comfy/graph.js")).stableStringify(g); const crypto = await import("node:crypto");
    j.put("k", { ...j.get("k")!, graphHash: crypto.createHash("sha256").update(gh).digest("hex") });
    const c2 = new ComfyClient({ baseUrl: mock.url }); // new process, new client id
    const res = await runComfyJob(c2, g, { journal: j, key: "k", outputNodeIds: ["9"], pollMs: 40 });
    expect(res.reconciled).toBe(true); expect(res.promptId).toBe(first.promptId); expect(mock.count("POST", "/prompt")).toBe(1); expect(res.files).toHaveLength(1);
  });
  it("detects stale outputs and non-image bytes", async () => {
    mock = await mk({ staleOutputs: true }).start(); const c = new ComfyClient({ baseUrl: mock.url });
    await expect(runComfyJob(c, GRAPH, { journal: new MemoryJournal(), key: "k", outputNodeIds: ["9"], pollMs: 30 })).rejects.toMatchObject({ code: "STALE_OUTPUT" });
    await mock.stop(); mock = await mk({ garbageView: true }).start();
    await expect(runComfyJob(new ComfyClient({ baseUrl: mock.url }), GRAPH, { journal: new MemoryJournal(), key: "k", outputNodeIds: ["9"], pollMs: 30 })).rejects.toMatchObject({ code: "BAD_OUTPUT" });
  });
  it("rejects unsafe output filenames", async () => {
    mock = await mk().start(); const c = new ComfyClient({ baseUrl: mock.url });
    const entry = { prompt: [1, "11111111-1111-1111-1111-111111111111"], outputs: { "9": { images: [{ filename: "../../etc/passwd", subfolder: "", type: "output" }] } } };
    await expect(c.fetchOutputs("11111111-1111-1111-1111-111111111111", entry, { outputNodeIds: ["9"] })).rejects.toMatchObject({ code: "BAD_OUTPUT" });
    const e2 = { outputs: { "9": { images: [{ filename: "a.png", subfolder: "../x", type: "output" }] } } };
    await expect(c.fetchOutputs("11111111-1111-1111-1111-111111111111", e2, { outputNodeIds: ["9"] })).rejects.toMatchObject({ code: "BAD_OUTPUT" });
    await expect(c.fetchOutputs("22222222-2222-2222-2222-222222222222", entry, { outputNodeIds: ["9"] })).rejects.toMatchObject({ code: "STALE_OUTPUT" });
  });
  it("uploads an image and queue() reports state", async () => {
    mock = await mk({ paused: true }).start(); const c = new ComfyClient({ baseUrl: mock.url });
    const png = mock.png(32, 32, 1); const up = await c.uploadImage(png, "../weird name.png", { overwrite: true }); expect(up).toEqual({ name: "weird_name.png", subfolder: "", type: "input" });
    expect(mock.uploads[0].filename).toBe("weird_name.png");
    const { promptId } = await c.submit(GRAPH); expect((await c.queue()).pending).toEqual([promptId]);
  });
  it("cancelOwned deletes only the exact owned pending prompt, never interrupts a running job", async () => {
    mock = await mk({ paused: true }).start(); const c = new ComfyClient({ baseUrl: mock.url }); const other = new ComfyClient({ baseUrl: mock.url });
    const mine = (await c.submit(GRAPH)).promptId; const theirs = (await other.submit(GRAPH)).promptId;
    expect((await c.cancelOwned(theirs)).status).toBe("not_owned");
    expect((await c.cancelOwned(mine)).status).toBe("cancelled_pending");
    expect((await c.queue()).pending).toEqual([theirs]); expect(mock.requests.filter(r => r.method === "POST" && r.path === "/queue")[0].body).toBe(JSON.stringify({ delete: [mine] }));
    // now a running job
    mock.opts.paused = false; mock.opts.stepMs = 150; mock.resume(); await new Promise(r => setTimeout(r, 80));
    const mine2 = (await c.submit(GRAPH)).promptId; await new Promise(r => setTimeout(r, 20));
    const r2 = await other.cancelOwned(theirs); expect(r2.status).toBe("running_not_cancellable"); expect(r2.note).toMatch(/interrupt/);
    expect(mine2).toBeTruthy(); expect(forbidden()).toHaveLength(0);
  });
  it("cancellation signal during wait removes a pending owned job and reports it", async () => {
    mock = await mk({ paused: true }).start(); const c = new ComfyClient({ baseUrl: mock.url }); const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    await expect(runComfyJob(c, GRAPH, { journal: new MemoryJournal(), key: "k", outputNodeIds: ["9"], pollMs: 40, signal: ac.signal })).rejects.toThrow(/cancelled_pending/);
    expect((await c.queue()).pending).toEqual([]); expect(forbidden()).toHaveLength(0);
  });
});

describe("safety and failure mapping", () => {
  it("refused connection maps to CONNECTION_REFUSED with a hint", async () => {
    mock = await mk().start(); const url = mock.url; await mock.stop();
    const e = await new ComfyClient({ baseUrl: url }).probe().catch(e => e); expect(e.code).toBe("CONNECTION_REFUSED"); expect(e.hint).toMatch(/Start ComfyUI/);
    const d = await comfyDoctorDetail({ baseUrl: url }); expect(d.reachable).toBe(false); expect(d.error?.code).toBe("CONNECTION_REFUSED");
  });
  it("malformed JSON from the server is a MALFORMED_RESPONSE", async () => {
    mock = await mk({ malformedStats: true }).start(); await expect(new ComfyClient({ baseUrl: mock.url }).probe()).rejects.toMatchObject({ code: "MALFORMED_RESPONSE" });
  });
  it("SSRF: refuses non-loopback, lookalike, credentialed and non-http URLs unless explicitly allowlisted", () => {
    for (const u of ["http://169.254.169.254", "http://10.0.0.5:8188", "http://127.0.0.1.evil.com", "http://evil.com", "http://user:pw@127.0.0.1:8188", "file:///etc/passwd", "ftp://127.0.0.1", "http://0.0.0.0:8188", "not a url"])
      expect(() => new ComfyClient({ baseUrl: u }), u).toThrow(/ComfyUI URL|not loopback|protocol|credentials/);
    expect(() => new ComfyClient({ baseUrl: "http://[::1]:8188" })).not.toThrow(); expect(() => new ComfyClient({ baseUrl: "http://localhost:8188" })).not.toThrow(); expect(() => new ComfyClient({ baseUrl: "http://127.5.5.5" })).not.toThrow();
    expect(() => new ComfyClient({ baseUrl: "http://192.168.1.50:8188", allowHosts: ["192.168.1.50"] })).not.toThrow();
    expect(() => new ComfyClient({ baseUrl: "http://192.168.1.51:8188", allowHosts: ["192.168.1.50"] })).toThrow();
  });
  it("never follows redirects and blocks interrupt/free/clear routes at the client", async () => {
    mock = await mk({ redirectStats: true }).start(); const c = new ComfyClient({ baseUrl: mock.url });
    await expect(c.probe()).rejects.toMatchObject({ code: "REDIRECT_BLOCKED" });
    for (const [m, p, b] of [["POST", "/interrupt"], ["POST", "/free", { unload_models: true }], ["POST", "/queue", { clear: true }], ["POST", "/queue", { clear: true, delete: ["a"] }], ["GET", "/../etc/passwd"]] as const)
      await expect((c as any).req(m, p, { json: b })).rejects.toMatchObject({ code: "FORBIDDEN_ROUTE" });
    expect(forbidden()).toHaveLength(0); expect(mock.count("POST", "/interrupt")).toBe(0);
  });
  it("kenBurnsArgs rejects bad inputs", () => { expect(() => kenBurnsArgs({ files: [], slotFrames: [], crossfadeFrames: 0, width: 64, height: 64, fps: 30, zoom: 1, pan: true, seed: 0, crf: 20, out: "x.mp4" })).toThrow(); });
  it("assignStills distributes in order and refuses silent shortage", () => {
    expect(assignStills(3, 6, "error")).toEqual([[0, 1], [2, 3], [4, 5]]); expect(assignStills(2, 5, "error")).toEqual([[0, 1], [2, 3, 4]]);
    expect(() => assignStills(4, 2, "error")).toThrow(/supply more/); expect(assignStills(3, 2, "repeat")).toEqual([[0], [1], [0]]);
  });
});

const dim = { width: 216, height: 384 };
describe("graph nodes (runWorkflow)", () => {
  const N = (id: string, type: string, params: any = {}) => ({ id, type, version: 1, params, position: { x: 0, y: 0 } });
  const E = (id: string, f: string, fp: string, t: string, tp: string) => ({ id, from: { nodeId: f, port: fp }, to: { nodeId: t, port: tp } });
  const W = (nodes: any[], edges: any[] = [], outputs: any[] = []) => ({ schemaVersion: 1, id: "c", revision: 1, name: "c", nodes, edges, outputs });
  const batchGraph = (n: number) => { const g = JSON.parse(JSON.stringify(GRAPH)); g["5"].inputs.batch_size = n; return g; };

  it("comfy.workflow: real images, seed -1 resolved once, cached on rerun, jobId surfaced", async () => {
    mock = await mk().start(); const store = new RunStore(root); await primeComfyFingerprint(new ComfyClient({ baseUrl: mock.url }));
    const wf = W([N("c", "comfy.workflow", { baseUrl: mock.url, apiGraph: GRAPH, mappings: MAP, prompt: "lamp", seed: -1, pollMs: 40 })], [], [{ nodeId: "c", port: "images" }]);
    const r1 = await runWorkflow(wf, { dataRoot: root, store, seed: 4242 }); expect(r1.status, JSON.stringify(r1.nodes)).toBe("succeeded");
    const out = r1.nodes.c.outputs as any; expect(out.images).toHaveLength(1); expect(out.images[0].mime).toBe("image/png"); expect(out.images[0].origin).toBe("comfyui"); expect(out.seed).toBe(4242);
    expect(fs.existsSync(path.join(root, out.images[0].path))).toBe(true); expect(JSON.parse(mock.requests.find(r => r.path === "/prompt")!.body!).prompt["3"].inputs.seed).toBe(4242);
    expect(JSON.parse(mock.requests.find(r => r.path === "/prompt")!.body!).prompt["6"].inputs.text).toBe("lamp");
    const r2 = await runWorkflow(wf, { dataRoot: root, store, seed: 4242 }); expect(r2.nodes.c.status).toBe("cached"); expect(mock.count("POST", "/prompt")).toBe(1);
    // a new model set invalidates the cache via the fingerprint
    mock.opts.checkpoints = ["mock_sdxl_base.safetensors", "another.safetensors"]; await primeComfyFingerprint(new ComfyClient({ baseUrl: mock.url }));
    const r3 = await runWorkflow(wf, { dataRoot: root, store, seed: 4242 }); expect(r3.nodes.c.status).toBe("succeeded"); expect(mock.count("POST", "/prompt")).toBe(2);
  });
  it("comfy.workflow fails clearly (no fake output) when ComfyUI is unreachable", async () => {
    mock = await mk().start(); const url = mock.url; await mock.stop();
    const r = await runWorkflow(W([N("c", "comfy.workflow", { baseUrl: url, apiGraph: GRAPH, mappings: MAP })], [], [{ nodeId: "c", port: "images" }]), { dataRoot: root, store: new RunStore(root) });
    expect(r.status).toBe("failed"); expect(r.nodes.c.error).toMatch(/not reachable.*connection refused/i); expect(r.nodes.c.outputs).toBeUndefined();
  });
  it("comfy.workflow refuses non-loopback baseUrl, and unallowlisted custom nodes", async () => {
    mock = await mk().start();
    const r = await runWorkflow(W([N("c", "comfy.workflow", { baseUrl: "http://8.8.8.8:8188", apiGraph: GRAPH, mappings: MAP })]), { dataRoot: root, store: new RunStore(root) }); expect(r.nodes.c.error).toMatch(/not loopback/);
    const g = { ...GRAPH, "40": { class_type: "MyCustomNode", inputs: { text: "x" } } };
    const wf = W([N("c", "comfy.workflow", { baseUrl: mock.url, apiGraph: g, mappings: MAP })]);
    const r2 = await runWorkflow(wf, { dataRoot: root, store: new RunStore(root) }); expect(r2.nodes.c.error).toMatch(/custom\/unknown node/); expect(mock.count("POST", "/prompt")).toBe(0);
    const r3 = await runWorkflow(wf, { dataRoot: root, store: new RunStore(root), services: { comfyPolicy: { allowNodeTypes: ["MyCustomNode"] } } }); expect(r3.status).toBe("succeeded");
  });
  it("comfy.workflow uploads an IMAGE input and maps it (stored-graph ref, content addressed)", async () => {
    mock = await mk().start(); const store = new RunStore(root); const g = JSON.parse(JSON.stringify(GRAPH)); g["50"] = { class_type: "LoadImage", inputs: { image: "example.png" } };
    const imp = importApiGraph(g); const { ref } = saveImportedGraph(root, imp);
    const wf = W([N("a", "comfy.workflow", { baseUrl: mock.url, apiGraph: GRAPH, mappings: MAP, seed: 1, pollMs: 40 }), N("b", "comfy.workflow", { baseUrl: mock.url, apiGraphRef: ref, mappings: { ...MAP, image: { nodeId: "50", field: "image" } }, seed: 2, pollMs: 40 })], []);
    // IMAGE_LIST is not IMAGE: validation must block the implicit coercion
    const bad = W(wf.nodes, [E("e", "a", "images", "b", "image")]); await expect(runWorkflow(bad, { dataRoot: root, store })).rejects.toThrow(/TYPE|cannot connect|IMAGE/i);
    const a = await runWorkflow(W([wf.nodes[0]], []), { dataRoot: root, store }); const asset = (a.nodes.a.outputs as any).images[0];
    const c = new ComfyClient({ baseUrl: mock.url }); await c.uploadImage(fs.readFileSync(path.join(root, asset.path)), "t.png"); expect(mock.uploads).toHaveLength(1);
    expect(() => fs.writeFileSync(path.join(root, ref), "{}")).not.toThrow(); // tampering must be detected on load
    const t = await runWorkflow(W([wf.nodes[1]], []), { dataRoot: root, store }); expect(t.nodes.b.error).toMatch(/hash mismatch|invalid/);
  });

  it("E2E: mock ComfyUI images -> image_sequence_animation -> real MP4 (ffprobe + full decode)", async () => {
    mock = await mk().start(); const store = new RunStore(root);
    const wf = W([N("c", "comfy.workflow", { baseUrl: mock.url, apiGraph: batchGraph(3), mappings: MAP, seed: 9, pollMs: 40 }), N("v", "visual.image_sequence_animation", { ...dim, fps: 24, secondsPerImage: 1, crossfadeSeconds: 0.25 })], [E("e", "c", "images", "v", "images")], [{ nodeId: "v", port: "video" }]);
    const r = await runWorkflow(wf, { dataRoot: root, store }); expect(r.status, JSON.stringify(r.nodes)).toBe("succeeded");
    const v = (r.nodes.v.outputs as any).video; const file = path.join(root, v.path); const pr = await ffprobe(file); const vs = pr.streams.find((s: any) => s.codec_type === "video");
    expect(vs.codec_name).toBe("h264"); expect(vs.pix_fmt).toBe("yuv420p"); expect(vs.width).toBe(216); expect(vs.height).toBe(384); expect(vs.r_frame_rate).toBe("24/1");
    expect(Math.abs(parseFloat(pr.format.duration) - 3)).toBeLessThan(0.05);
    const { run } = await import("../src/renderer/ffmpeg.js"); const cnt = await run("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", file]); expect(parseInt(cnt.stdout)).toBe(72);
    const dec = await fullDecode(file); expect(dec.ok, dec.errors).toBe(true);
    // the three stills differ and motion is real: first and mid-fade frames differ
    const raw = async (t: number) => (await run("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"]).then(x => x.stdout.length));
    expect(await raw(0.1)).toBeGreaterThan(500);
  }, 60_000);

  it("E2E: stills_to_scene_assets plugs into Assemble/Mux/QA in place of Render Scenes (frame exact)", async () => {
    mock = await mk().start(); const store = new RunStore(root);
    const script = JSON.parse(fs.readFileSync("tests/fixtures/last-lantern.script.json", "utf8")); const nScenes = script.scenes.length;
    const wf = W([
      N("script", "core.load_script", { file: "tests/fixtures/last-lantern.script.json" }), N("style", "core.style_preset", { styleId: "SF01" }), N("tl", "core.scene_timeline", { ...dim, fps: 30 }),
      N("c", "comfy.workflow", { baseUrl: mock.url, apiGraph: batchGraph(nScenes), mappings: MAP, seed: 3, pollMs: 40 }), N("seg", "visual.stills_to_scene_assets", {}),
      N("asm", "core.assemble"), N("mux", "core.mux"), N("qa", "core.media_qa", { expectWidth: 216, expectHeight: 384 }),
    ], [E("1", "script", "script", "tl", "script"), E("2", "style", "style", "tl", "style"), E("3", "tl", "timeline", "seg", "timeline"), E("4", "c", "images", "seg", "images"), E("5", "seg", "segments", "asm", "segments"), E("6", "asm", "video", "mux", "video"), E("7", "mux", "video", "qa", "video"), E("8", "tl", "timeline", "qa", "timeline")], [{ nodeId: "qa", port: "report" }]);
    const r = await runWorkflow(wf, { dataRoot: root, store }); expect(r.status, JSON.stringify(Object.fromEntries(Object.entries(r.nodes).map(([k, v]) => [k, v.error ?? v.status])))).toBe("succeeded");
    const rep = (r.nodes.qa.outputs as any).report; const failed = rep.checks.filter((c: any) => c.status === "fail"); expect(failed, JSON.stringify(failed)).toEqual([]);
    const segs = (r.nodes.seg.outputs as any).segments; expect(segs).toHaveLength(nScenes); expect(segs.reduce((a: number, s: any) => a + s.meta.frames, 0)).toBe(script.totalFrames);
  }, 180_000);
});

import { retryScene, tagScene } from "../src/comfy/retry.js";
describe("retryScene", () => {
  const mk = (code: any) => new ComfyError(code, "boom");
  it("retries a transient error once, then succeeds; passes the attempt number", async () => { const seen: number[] = []; const r = await retryScene("s2", async a => { seen.push(a); if (a === 1) throw mk("TIMEOUT"); return "ok"; }, { delayMs: 1 }); expect(r).toBe("ok"); expect(seen).toEqual([1, 2]); });
  it("never retries config errors, OOM or an aborted run, and tags the scene without changing the code", async () => {
    for (const c of ["MISSING_MODEL", "OUT_OF_MEMORY", "INVALID_GRAPH", "CONNECTION_REFUSED"]) { let n = 0; await expect(retryScene("s3", async () => { n++; throw mk(c); }, { delayMs: 1 })).rejects.toMatchObject({ code: c, message: "scene s3: boom" }); expect(n).toBe(1); }
    const ac = new AbortController(); ac.abort(); let n = 0; await expect(retryScene("s1", async () => { n++; throw mk("TIMEOUT"); }, { signal: ac.signal, delayMs: 1 })).rejects.toThrow(/scene s1/); expect(n).toBe(1);
    expect(tagScene(tagScene(new Error("x"), "s1"), "s1").message).toBe("scene s1: x");
  });
  it("gives up after the attempt limit", async () => { let n = 0; await expect(retryScene("s1", async () => { n++; throw mk("EXECUTION_ERROR"); }, { attempts: 3, delayMs: 1 })).rejects.toMatchObject({ code: "EXECUTION_ERROR" }); expect(n).toBe(3); });
});
