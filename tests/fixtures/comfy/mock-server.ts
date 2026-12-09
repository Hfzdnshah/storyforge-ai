import http from "node:http"; import crypto from "node:crypto"; import type { Duplex } from "node:stream";
import { createCanvas } from "@napi-rs/canvas";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const combo = (opts: string[]) => [opts, {}];
export function buildObjectInfo(checkpoints: string[]) {
  const core = (extra: any) => ({ python_module: "nodes", category: "mock", ...extra });
  return {
    CheckpointLoaderSimple: core({ input: { required: { ckpt_name: combo(checkpoints) } }, output: ["MODEL", "CLIP", "VAE"] }),
    CLIPTextEncode: core({ input: { required: { text: ["STRING", { multiline: true }], clip: ["CLIP"] } } }),
    KSampler: core({ input: { required: { seed: ["INT", {}], steps: ["INT", {}], cfg: ["FLOAT", {}], sampler_name: combo(["euler", "dpmpp_2m"]), scheduler: combo(["normal", "karras"]), denoise: ["FLOAT", {}], model: ["MODEL"], positive: ["CONDITIONING"], negative: ["CONDITIONING"], latent_image: ["LATENT"] } } }),
    EmptyLatentImage: core({ input: { required: { width: ["INT", {}], height: ["INT", {}], batch_size: ["INT", {}] } } }),
    VAEDecode: core({ input: { required: { samples: ["LATENT"], vae: ["VAE"] } } }),
    SaveImage: core({ input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", {}] } }, output_node: true }),
    LoadImage: core({ input: { required: { image: combo(["example.png"]) } } }),
    MyCustomNode: { python_module: "custom_nodes.my_pack", category: "custom", input: { required: { text: ["STRING", {}] } } },
    OpenAIDalle: { python_module: "comfy_api_nodes.nodes_openai", category: "api node/image/OpenAI", input: { required: { prompt: ["STRING", {}] } } },
  } as Record<string, any>;
}

export interface MockOptions {
  checkpoints?: string[]; stepMs?: number; steps?: number;
  failExecution?: "oom" | "error"; /** fail only the first N jobs with an execution error, then behave normally */ failFirstJobs?: number; dropWsAtStep?: number; paused?: boolean;
  malformedStats?: boolean; redirectStats?: boolean; staleOutputs?: boolean; garbageView?: boolean; hideHistoryUntilDone?: boolean;
  version?: string;
}
interface Job { id: string; number: number; graph: any; clientId?: string; state: "pending" | "running" | "done" | "error" }
export interface Rec { method: string; path: string; query: string; body?: string }

export class MockComfy {
  opts: Required<MockOptions>; server!: http.Server; port = 0; requests: Rec[] = []; uploads: Array<{ filename: string; size: number }> = [];
  jobs = new Map<string, Job>(); history: Record<string, any> = {}; files = new Map<string, Buffer>(); sockets = new Set<{ s: Duplex; clientId?: string }>(); private counter = 0; private working = false;
  constructor(o: MockOptions = {}) { this.opts = { checkpoints: ["mock_sdxl_base.safetensors"], stepMs: 30, steps: 4, failExecution: undefined as any, dropWsAtStep: 0, failFirstJobs: 0, paused: false, malformedStats: false, redirectStats: false, staleOutputs: false, garbageView: false, hideHistoryUntilDone: true, version: "0.3.99-mock", ...o }; }
  get url() { return `http://127.0.0.1:${this.port}`; }
  count(method: string, pathPrefix: string) { return this.requests.filter(r => r.method === method && r.path.startsWith(pathPrefix)).length; }
  async start() {
    this.server = http.createServer((q, r) => this.handle(q, r).catch(e => { r.statusCode = 500; r.end(String(e)); }));
    this.server.on("upgrade", (req, sock) => this.upgrade(req, sock as Duplex));
    await new Promise<void>(r => this.server.listen(0, "127.0.0.1", r)); this.port = (this.server.address() as any).port; return this;
  }
  async stop() { for (const s of this.sockets) s.s.destroy(); this.server.closeAllConnections?.(); await new Promise<void>(r => this.server.close(() => r())); }
  resume() { this.opts.paused = false; void this.pump(); }
  dropSockets() { for (const s of this.sockets) s.s.destroy(); this.sockets.clear(); }

  // ---- ws ----
  private upgrade(req: http.IncomingMessage, sock: Duplex) {
    const u = new URL(req.url!, "http://x"); this.requests.push({ method: "WS", path: u.pathname, query: u.search });
    if (u.pathname !== "/ws") { sock.destroy(); return; }
    const key = req.headers["sec-websocket-key"] as string; const acc = crypto.createHash("sha1").update(key + GUID).digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
    const entry = { s: sock, clientId: u.searchParams.get("clientId") ?? undefined }; this.sockets.add(entry);
    sock.on("data", d => { if ((d[0] & 0x0f) === 8) { try { sock.write(Buffer.from([0x88, 0])); sock.end(); } catch {} } });
    sock.on("close", () => this.sockets.delete(entry)); sock.on("error", () => this.sockets.delete(entry));
    this.send(entry, { type: "status", data: { status: { exec_info: { queue_remaining: this.pendingCount() } }, sid: entry.clientId } });
  }
  private send(e: { s: Duplex }, msg: unknown) {
    const p = Buffer.from(JSON.stringify(msg)); const h = p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
    try { e.s.write(Buffer.concat([h, p])); } catch {}
  }
  private bcast(job: Job, msg: unknown) { for (const s of this.sockets) if (!job.clientId || s.clientId === job.clientId) this.send(s, msg); }
  private pendingCount() { return [...this.jobs.values()].filter(j => j.state === "pending").length; }

  // ---- job engine ----
  private async pump() {
    if (this.working) return; this.working = true;
    try {
      for (;;) {
        if (this.opts.paused) break;
        const job = [...this.jobs.values()].find(j => j.state === "pending"); if (!job) break;
        await this.run(job);
      }
    } finally { this.working = false; }
  }
  private sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }
  private async run(job: Job) {
    job.state = "running"; const id = job.id;
    this.bcast(job, { type: "execution_start", data: { prompt_id: id } });
    const ks = Object.entries<any>(job.graph).find(([, n]) => n.class_type === "KSampler");
    for (let i = 1; i <= this.opts.steps; i++) {
      await this.sleep(this.opts.stepMs);
      this.bcast(job, { type: "executing", data: { node: ks?.[0] ?? "3", prompt_id: id } });
      this.bcast(job, { type: "progress", data: { value: i, max: this.opts.steps, prompt_id: id, node: ks?.[0] ?? "3" } });
      if (this.opts.dropWsAtStep === i) this.dropSockets();
      if ((this.opts.failExecution || job.number <= this.opts.failFirstJobs) && i === 2) {
        const oom = this.opts.failExecution === "oom";
        const m = { prompt_id: id, node_id: "3", node_type: "KSampler", exception_message: oom ? "Allocation on device 0 would exceed allowed memory. CUDA out of memory." : "boom", exception_type: oom ? "torch.OutOfMemoryError" : "RuntimeError" };
        this.history[id] = { prompt: [job.number, id, job.graph, { client_id: job.clientId }, []], outputs: {}, status: { status_str: "error", completed: false, messages: [["execution_start", { prompt_id: id }], ["execution_error", m]] } };
        job.state = "error"; this.bcast(job, { type: "execution_error", data: m }); return;
      }
    }
    const lat = Object.values<any>(job.graph).find(n => n.class_type === "EmptyLatentImage")?.inputs ?? {};
    const seed = Number(ks?.[1].inputs.seed ?? 0); const png = this.png(Math.min(512, Number(lat.width) || 128), Math.min(512, Number(lat.height) || 128), seed);
    const save = Object.entries<any>(job.graph).find(([, n]) => n.class_type === "SaveImage")?.[0] ?? "9";
    const batch = Math.max(1, Math.min(8, Number(lat.batch_size) || 1)); const imgs: any[] = [];
    for (let b = 0; b < batch; b++) { const filename = `storyforge_${String(job.number).padStart(5, "0")}_${b}.png`; if (!this.opts.staleOutputs) this.files.set(filename, b === 0 ? png : this.png(Math.min(512, Number(lat.width) || 128), Math.min(512, Number(lat.height) || 128), seed + b * 53)); imgs.push({ filename, subfolder: "", type: "output" }); }
    this.history[id] = { prompt: [job.number, id, job.graph, { client_id: job.clientId }, [save]], outputs: { [save]: { images: imgs } }, status: { status_str: "success", completed: true, messages: [["execution_start", { prompt_id: id }], ["execution_success", { prompt_id: id }]] } };
    job.state = "done"; this.bcast(job, { type: "executing", data: { node: null, prompt_id: id } });
  }
  png(w: number, h: number, seed: number) {
    const c = createCanvas(w, h), x = c.getContext("2d"); const hue = Math.abs(seed) % 360;
    const g = x.createLinearGradient(0, 0, w, h); g.addColorStop(0, `hsl(${hue},70%,30%)`); g.addColorStop(1, `hsl(${(hue + 80) % 360},80%,60%)`); x.fillStyle = g; x.fillRect(0, 0, w, h);
    x.fillStyle = "rgba(255,255,255,0.85)"; x.beginPath(); x.arc(w / 2, h / 2, Math.min(w, h) / 5, 0, Math.PI * 2); x.fill(); return c.toBuffer("image/png");
  }

  // ---- http ----
  private body(q: http.IncomingMessage): Promise<Buffer> { return new Promise(r => { const a: Buffer[] = []; q.on("data", d => a.push(d)); q.on("end", () => r(Buffer.concat(a))); }); }
  private json(r: http.ServerResponse, code: number, o: unknown) { const b = JSON.stringify(o); r.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(b) }); r.end(b); }
  private async handle(q: http.IncomingMessage, r: http.ServerResponse) {
    const u = new URL(q.url!, "http://x"); const raw = await this.body(q); const isMultipart = (q.headers["content-type"] ?? "").startsWith("multipart/");
    this.requests.push({ method: q.method!, path: u.pathname, query: u.search, body: isMultipart ? undefined : raw.toString("utf8").slice(0, 200000) });
    const p = u.pathname;
    if (q.method === "GET" && p === "/system_stats") {
      if (this.opts.redirectStats) { r.writeHead(302, { location: "http://evil.invalid/steal" }); return r.end(); }
      if (this.opts.malformedStats) { r.writeHead(200, { "content-type": "application/json" }); return r.end("{not json"); }
      return this.json(r, 200, { system: { os: "posix", comfyui_version: this.opts.version, python_version: "3.11.0 mock", embedded_python: false }, devices: [{ name: "cuda:0 Mock GPU", type: "cuda", index: 0, vram_total: 12e9, vram_free: 10e9, torch_vram_total: 12e9, torch_vram_free: 10e9 }] });
    }
    if (q.method === "GET" && p === "/object_info") return this.json(r, 200, buildObjectInfo(this.opts.checkpoints));
    if (q.method === "POST" && p === "/prompt") {
      let body: any; try { body = JSON.parse(raw.toString("utf8")); } catch { return this.json(r, 400, { error: { type: "invalid_json", message: "bad json", details: "", extra_info: {} }, node_errors: {} }); }
      const g = body?.prompt; const oi = buildObjectInfo(this.opts.checkpoints); const ne: any = {};
      if (!g || typeof g !== "object") return this.json(r, 400, { error: { type: "no_prompt", message: "No prompt provided", details: "", extra_info: {} }, node_errors: {} });
      for (const [id, n] of Object.entries<any>(g)) {
        if (!oi[n.class_type]) return this.json(r, 400, { error: { type: "missing_node_type", message: `Node '${n.class_type}' not found. The custom node may not be installed.`, details: `Node ID '#${id}'`, extra_info: { node_id: id, class_type: n.class_type } }, node_errors: {} });
        for (const [f, v] of Object.entries<any>(n.inputs)) { const spec = oi[n.class_type].input.required[f]; if (spec && Array.isArray(spec[0]) && typeof v === "string" && !spec[0].includes(v)) (ne[id] ??= { errors: [], dependent_outputs: ["9"], class_type: n.class_type }).errors.push({ type: "value_not_in_list", message: "Value not in list", details: `${f}: '${v}' not in [${spec[0].map((x: string) => `'${x}'`).join(", ")}]`, extra_info: { input_name: f, input_config: spec, received_value: v } }); }
      }
      if (Object.keys(ne).length) return this.json(r, 400, { error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation", details: "", extra_info: {} }, node_errors: ne });
      const id = crypto.randomUUID(); this.jobs.set(id, { id, number: ++this.counter, graph: g, clientId: body.client_id, state: "pending" }); void this.pump();
      return this.json(r, 200, { prompt_id: id, number: this.counter, node_errors: {} });
    }
    if (q.method === "GET" && p.startsWith("/history/")) {
      const id = p.slice(9); const h = this.history[id]; return this.json(r, 200, h ? { [id]: h } : {});
    }
    if (q.method === "GET" && p === "/queue") {
      const ent = (j: Job) => [j.number, j.id, j.graph, { client_id: j.clientId }, []];
      return this.json(r, 200, { queue_running: [...this.jobs.values()].filter(j => j.state === "running").map(ent), queue_pending: [...this.jobs.values()].filter(j => j.state === "pending").map(ent) });
    }
    if (q.method === "POST" && p === "/queue") {
      const b = JSON.parse(raw.toString("utf8") || "{}"); if (b.clear) { for (const [k, j] of this.jobs) if (j.state === "pending") this.jobs.delete(k); }
      for (const id of b.delete ?? []) { if (this.jobs.get(id)?.state === "pending") this.jobs.delete(id); }
      return this.json(r, 200, {});
    }
    if (q.method === "POST" && (p === "/interrupt" || p === "/free")) return this.json(r, 200, {});
    if (q.method === "GET" && p === "/view") {
      const f = u.searchParams.get("filename") ?? ""; const buf = this.files.get(f);
      if (!buf) { r.writeHead(404); return r.end("not found"); }
      const out = this.opts.garbageView ? Buffer.from("this is not an image at all") : buf;
      r.writeHead(200, { "content-type": "image/png", "content-length": out.length }); return r.end(out);
    }
    if (q.method === "POST" && p === "/upload/image") {
      const m = /filename="([^"]+)"/.exec(raw.toString("latin1")); this.uploads.push({ filename: m?.[1] ?? "", size: raw.length });
      return this.json(r, 200, { name: m?.[1] ?? "x.png", subfolder: "", type: "input" });
    }
    r.writeHead(404); r.end("nope");
  }
}
