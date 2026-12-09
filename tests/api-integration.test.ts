import { describe, it, expect, beforeEach, afterEach } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { spawn } from "node:child_process";
import { createServer, type StudioServer } from "../src/api/server.js"; import { comfyBaseUrls, primeComfyForWorkflow } from "../src/api/comfyPrime.js";
import { MockProvider, mockAccount } from "../src/publishing/index.js"; import { resetComfyFingerprints } from "../src/comfy/index.js";
import { MockComfy } from "./fixtures/comfy/mock-server.js";

const GRAPH = JSON.parse(fs.readFileSync("tests/fixtures/comfy/txt2img.api.json", "utf8"));
const MAP = { prompt: { nodeId: "6", field: "text" }, seed: { nodeId: "3", field: "seed" }, outputNodeIds: ["9"] };
const N = (id: string, type: string, params: any = {}) => ({ id, type, version: 1, params, position: { x: 0, y: 0 } });
const W = (id: string, nodes: any[]) => ({ schemaVersion: 1, id, revision: 1, name: id, nodes, edges: [], outputs: [] });
const comfyWf = (id: string, baseUrl: string) => W(id, [N("c", "comfy.workflow", { baseUrl, apiGraph: GRAPH, mappings: MAP, prompt: "lamp", seed: 1, pollMs: 40, timeoutSec: 10 })]);

let root: string, S: StudioServer | undefined, mock: MockComfy | undefined;
beforeEach(() => { resetComfyFingerprints(); root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-apiint-")); });
afterEach(async () => { await S?.close(); S = undefined; await mock?.stop().catch(() => {}); mock = undefined; });
const json = async (method: string, url: string, payload?: any) => { const r = await S!.app.inject({ method: method as any, url, payload }); return { status: r.statusCode, body: r.json() as any }; };
async function waitRun(id: string) { for (let i = 0; i < 400; i++) { const r = (await json("GET", `/api/runs/${id}`)).body; if (!["queued", "running"].includes(r.status)) return r; await new Promise(r => setTimeout(r, 25)); } throw new Error("timeout"); }
const probes = () => mock!.requests.filter(r => r.path === "/object_info" || r.path === "/system_stats");

describe("publishing routes are wired (dry-run)", () => {
  it("serves /api/publishing/* with an injected mock provider and reports dryRun", async () => {
    S = await createServer({ dataRoot: root, publishing: { provider: new MockProvider({ accounts: [mockAccount("acc_tt_0001aaaa", "tiktok")] }) } });
    const a = await json("GET", "/api/publishing/accounts");
    expect(a.status).toBe(200); expect(a.body.dryRun).toBe(true); expect(a.body.accounts).toHaveLength(1); expect(a.body.accounts[0].platform).toBe("tiktok");
    expect((await json("GET", "/api/publishing/jobs")).status).toBe(200);
    expect((await json("GET", "/api/publishing/jobs/nope")).status).toBe(404);
    expect(S.publishing.live).toBe(false);
  });
  it("default server (no provider injected) is dry-run unless STORYFORGE_PUBLISH_LIVE=1", async () => {
    const prev = process.env.STORYFORGE_PUBLISH_LIVE; delete process.env.STORYFORGE_PUBLISH_LIVE;
    try { S = await createServer({ dataRoot: root }); expect(S.publishing.live).toBe(false); expect((await json("GET", "/api/publishing/jobs")).status).toBe(200); }
    finally { if (prev !== undefined) process.env.STORYFORGE_PUBLISH_LIVE = prev; }
  });
});

describe("ComfyUI fingerprint priming", () => {
  it("comfyBaseUrls finds only comfy.workflow nodes, deduplicated", () => {
    expect(comfyBaseUrls(W("x", [N("a", "core.script_inline")]))).toEqual([]);
    expect(comfyBaseUrls(W("x", [N("a", "comfy.workflow", { baseUrl: "http://127.0.0.1:1" }), N("b", "comfy.workflow", { baseUrl: "http://127.0.0.1:1" })]))).toEqual(["http://127.0.0.1:1"]);
    expect(comfyBaseUrls(null)).toEqual([]);
  });
  it("is non-fatal when ComfyUI is unreachable", async () => {
    const logs: string[] = []; const r = await primeComfyForWorkflow(comfyWf("x", "http://127.0.0.1:1"), m => logs.push(m));
    expect(r.failed).toEqual(["http://127.0.0.1:1"]); expect(r.primed).toEqual([]); expect(logs[0]).toMatch(/continuing/);
  });
  it("API queue worker primes the fingerprint (probes the mock) before a comfy run", async () => {
    mock = await new MockComfy({ stepMs: 15 }).start(); S = await createServer({ dataRoot: root, projectRoot: process.cwd() });
    const wf = (await json("POST", "/api/workflows", comfyWf("cw", mock.url))); expect(wf.status).toBe(201);
    const q = await json("POST", `/api/workflows/${wf.body.workflow?.id ?? wf.body.id}/runs`, {}); expect(q.status).toBe(202);
    const run = await waitRun(q.body.runId); expect(run.status).toBe("succeeded");
    expect(probes().length).toBeGreaterThan(0);
    const firstPrompt = mock.requests.findIndex(r => r.path === "/prompt"); const firstProbe = mock.requests.findIndex(r => r.path === "/object_info"); expect(firstProbe).toBeGreaterThanOrEqual(0); expect(firstProbe).toBeLessThan(firstPrompt);
  });
  it("API queue worker still runs the workflow (node fails cleanly) when ComfyUI is down", async () => {
    S = await createServer({ dataRoot: root, projectRoot: process.cwd() });
    const wf = await json("POST", "/api/workflows", comfyWf("cd", "http://127.0.0.1:1")); const q = await json("POST", `/api/workflows/${wf.body.workflow?.id ?? wf.body.id}/runs`, {});
    expect(q.status).toBe(202); expect((await waitRun(q.body.runId)).status).toBe("failed");
  });
  it("does not touch ComfyUI for workflows without comfy nodes", async () => {
    mock = await new MockComfy({ stepMs: 15 }).start(); await primeComfyForWorkflow(W("x", [N("a", "core.script_inline")]));
    expect(mock.requests).toHaveLength(0);
  });
});

describe("CLI", () => {
  // async spawn: the in-process mock ComfyUI server must keep serving while the CLI child runs (spawnSync would block it)
  const sf = (args: string[], env: Record<string, string>) => new Promise<{ stdout: string; stderr: string }>((res, rej) => {
    const c = spawn("npx", ["tsx", "src/cli/index.ts", ...args], { env: { ...process.env, STORYFORGE_DATA: root, ...env } }); let stdout = "", stderr = "";
    c.stdout.on("data", d => stdout += d); c.stderr.on("data", d => stderr += d); c.on("error", rej); c.on("close", () => res({ stdout, stderr }));
  });
  it("doctor reports detailed ComfyUI info via comfyDoctorDetail", async () => {
    mock = await new MockComfy({ stepMs: 15 }).start(); const d = JSON.parse((await sf(["doctor"], { COMFY_URL: mock.url })).stdout);
    expect(d.comfyui).toMatchObject({ reachable: true, verified: "live-probe", gpuBackend: "cuda", checkpointCount: 1 }); expect(d.comfyui.version).toBe("0.3.99-mock");
  });
  it("doctor degrades gracefully when ComfyUI is unreachable", async () => {
    const d = JSON.parse((await sf(["doctor"], { COMFY_URL: "http://127.0.0.1:1" })).stdout); expect(d.comfyui).toMatchObject({ reachable: false, verified: "not-reachable" }); expect(d.comfyui.error.code).toBeTruthy();
  });
  it("workflow run primes the fingerprint (probes the mock) before running", async () => {
    mock = await new MockComfy({ stepMs: 15 }).start(); const f = path.join(root, "wf.json"); fs.writeFileSync(f, JSON.stringify(comfyWf("cli", mock.url)));
    const r = await sf(["workflow", "run", "--file", f], {}); expect(JSON.parse(r.stdout).status).toBe("succeeded"); expect(probes().length).toBeGreaterThan(0);
  });
});

describe("recorded voice upload", () => {
  const mkWav = (sec: number, f: string) => new Promise<void>((res, rej) => { const p = spawn("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `sine=f=300:d=${sec}`, f]); p.on("close", c => c === 0 ? res() : rej(new Error("ffmpeg"))); });
  const up = (body: Buffer, name: string) => S!.app.inject({ method: "POST", url: `/api/voice/upload?name=${name}`, payload: body, headers: { "content-type": "application/octet-stream" } });
  it("stores a valid recording under <data>/voice and reports its duration; rejects junk and deletes it", async () => {
    S = await createServer({ dataRoot: root }); const f = path.join(root, "t.wav"); await mkWav(2, f);
    const ok = await up(fs.readFileSync(f), "me.wav"); expect(ok.statusCode).toBe(201); const b = ok.json(); expect(b.file).toMatch(/^voice\/rec_[0-9a-f]{16}\.wav$/); expect(b.durationSec).toBeGreaterThan(1.9); expect(fs.existsSync(path.join(root, b.file))).toBe(true);
    const bad = await up(Buffer.from("not audio at all, definitely not a wav file ".repeat(10)), "x.wav"); expect(bad.statusCode).toBe(422);
    expect(fs.readdirSync(path.join(root, "voice"))).toEqual([path.basename(b.file)]);
    expect((await up(fs.readFileSync(f), "x.exe")).statusCode).toBe(400);
    const wf = await json("POST", "/api/creator/projects", { brief: { title: "T", idea: "An idea about cats.", durationSeconds: 15, styleId: "SF01", voice: { engine: "import", file: b.file } } }); expect(wf.status).toBe(201);
  });
});
