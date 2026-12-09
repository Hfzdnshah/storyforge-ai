import type { CreatorOptions } from "../creator/template.js";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import crypto from "node:crypto"; import { probeVoice } from "../nodes/voice.js";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { z } from "zod";
import "../nodes/index.js";
import { RunStore, listNodes } from "../runtime/index.js";
import { loadStyles } from "../renderer/styles.js"; import { schemaState } from "../runtime/migrations.js"; import { MAX_REFERENCE_BYTES, REFERENCE_EXT, analyzeReference } from "../renderer/reference.js"; import { VariantError, VariantName, buildVariant, deleteVariant, nextVariantId, previewVariant, saveVariant, setUserStylesDir } from "../renderer/variants.js";
import { run as runCmd } from "../renderer/ffmpeg.js";
import { loadSettings, saveSettings, Settings } from "../providers/settings.js"; import { providerStatuses } from "../providers/status.js"; import { generateScript, OllamaError } from "../providers/ollama.js";
import { StudioService } from "./service.js";
import { RunQueue } from "./queue.js";
import { PublishingService, PublishingStore, createZernioProvider, registerPublishingRoutes } from "../publishing/index.js";
import type { PublishingProvider } from "../publishing/provider.js";
import { registerSeriesRoutes } from "../series/routes.js";
import { ApiError, conflict, invalid, notFound } from "./errors.js";

export interface ServerOptions { dataRoot: string; projectRoot?: string; webDist?: string; logger?: boolean; /** publishing: dry-run unless STORYFORGE_PUBLISH_LIVE=1 (and then still needs owner consent). Tests inject a mock provider. */ publishing?: { provider?: PublishingProvider; service?: PublishingService }; policy?: { requireApprovals: boolean; requiredGates: number; requiredGatesExport: number } }
export interface StudioServer { publishing: PublishingService; app: FastifyInstance; store: RunStore; service: StudioService; queue: RunQueue; recovered: string[]; close(): Promise<void> }

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const hostOf = (h?: string) => (h ?? "").replace(/:\d+$/, "").toLowerCase();
const parse = <T extends z.ZodTypeAny>(schema: T, v: unknown): z.infer<T> => {
  const r = schema.safeParse(v); if (!r.success) throw invalid("invalid request", { issues: r.error.issues.map(i => ({ path: i.path.join("."), message: i.message })) }); return r.data;
};
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

export async function createServer(o: ServerOptions): Promise<StudioServer> {
  const dataRoot = path.resolve(o.dataRoot); const store = new RunStore(dataRoot); const service = new StudioService(store, dataRoot);
  const recovered = service.recover().interruptedRuns;
  const queue = new RunQueue(service, o.projectRoot ?? process.cwd(), o.policy, () => ({ comfyBaseUrl: loadSettings(dataRoot).comfy.url }));
  const app = Fastify({ logger: o.logger ?? false, bodyLimit: 8 * 1024 * 1024 });

  // local-only guard: reject foreign Host (DNS rebinding) and foreign Origin on any request
  app.addHook("onRequest", async (req) => {
    if (!LOCAL_HOSTS.has(hostOf(req.headers.host))) throw new ApiError(403 as any, "BAD_REQUEST", "this API only answers local requests");
    const origin = req.headers.origin;
    if (origin) { let h = ""; try { h = new URL(origin).hostname.toLowerCase(); } catch { /* invalid */ } if (!LOCAL_HOSTS.has(h)) throw new ApiError(403 as any, "BAD_REQUEST", "cross-origin requests are not allowed"); }
  });
  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ApiError) return reply.status(err.status).send(err.toJSON());
    if (err?.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ code: err.statusCode === 413 ? "BAD_REQUEST" : "BAD_REQUEST", message: String(err.message) });
    app.log.error(err); return reply.status(500).send({ code: "INTERNAL", message: "internal error" });
  });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === "GET" && !req.url.startsWith("/api/") && o.webDist && fs.existsSync(path.join(o.webDist, "index.html"))) return reply.type("text/html").send(fs.createReadStream(path.join(o.webDist, "index.html")));
    return reply.status(404).send({ code: "NOT_FOUND", message: `no route ${req.method} ${req.url.split("?")[0]}` });
  });

  // ---- system ----
  let ffmpegProbe: Promise<{ ok: boolean; version?: string }> | undefined;
  const probeFfmpeg = () => ffmpegProbe ??= runCmd("ffmpeg", ["-version"]).then(r => ({ ok: r.code === 0, version: r.stdout.split("\n")[0] })).catch(() => ({ ok: false }));
  app.get("/api/health", async () => ({ ok: true, schema: (({ current, latest }) => ({ current, latest }))(schemaState(store.db)), node: process.version, ffmpeg: await probeFfmpeg(), queue: { depth: queue.depth }, nodeTypes: listNodes().length, styles: loadStyles().length, recoveredInterruptedRuns: recovered.length, integrations: { comfy: "not_probed", publishing: "not_configured" } }));
  // custom style variants: a built-in style plus validated colour/caption/motion overrides, stored under <data>/styles. Built-ins are never modified.
  setUserStylesDir(path.join(dataRoot, "styles"));
  const vErr = (e: unknown) => { if (e instanceof VariantError) throw e.code === "NOT_FOUND" ? notFound("custom style") : e.code === "IN_USE" ? conflict("CONFLICT", e.message) : invalid(e.message); throw e; };
  const builtin = (id: unknown) => { const b = loadStyles().find(x => x.id === id && !x.variantOf); if (!b) throw invalid(`unknown built-in style "${String(id)}"`); return b; };
  app.post("/api/styles/variants", async (req, reply) => {
    const b: any = req.body ?? {}; try {
      const base = builtin(b.baseId); const name = VariantName.parse(b.name); const id = nextVariantId(base.id, loadStyles().map(x => x.id));
      const { style, warnings } = buildVariant(base, id, name, b.overrides ?? {}); saveVariant(style); return reply.status(201).send({ style, warnings });
    } catch (e) { if (e instanceof z.ZodError) throw invalid("name is required (1-60 characters)"); return vErr(e); }
  });
  app.delete("/api/styles/variants/:id", async (req, reply) => {
    const id = (req.params as any).id; try { const users = service.workflowsUsingStyle(id); if (users.length) throw new VariantError(`${id} is used by ${users.length} project(s); change their style first`, "IN_USE"); deleteVariant(id); return reply.status(204).send(); } catch (e) { return vErr(e); }
  });
  // reference analyzer: a user-supplied image or video is analysed for abstract look statistics and deleted right after. Nothing is stored or copied into styles.
  app.post("/api/styles/analyze-reference", { bodyLimit: MAX_REFERENCE_BYTES }, async (req) => {
    const buf = req.body as Buffer; if (!Buffer.isBuffer(buf) || buf.length < 100) throw invalid("send the reference file as the raw request body (content-type application/octet-stream)");
    const ext = path.extname(String((req.query as any).name ?? "")).toLowerCase(); if (!REFERENCE_EXT.has(ext)) throw invalid("unsupported reference type (png, jpg, webp, mp4, mov, webm, mkv)");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-ref-")); const f = path.join(dir, `ref${ext}`);
    try { fs.writeFileSync(f, buf); return await analyzeReference(f, ext); } catch (e: any) { throw invalid(String(e?.message ?? e).slice(0, 300)); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  app.post("/api/styles/preview", async (req, reply) => {
    const b: any = req.body ?? {}; try {
      const style = b.overrides !== undefined ? buildVariant(builtin(b.baseId), "preview-v1", "Preview", b.overrides).style : loadStyles().find(x => x.id === b.styleId); if (!style) throw invalid(`unknown style "${String(b.styleId)}"`);
      return reply.header("cache-control", "no-store").type("image/png").send(previewVariant(style, typeof b.motif === "string" ? b.motif : undefined, typeof b.caption === "string" ? b.caption : undefined));
    } catch (e) { return vErr(e); }
  });
  app.get("/api/styles", async () => loadStyles().map(s => ({ id: s.id, name: s.name, category: s.category, version: s.version, tags: s.tags, description: s.description, recommendedUse: s.recommendedUse, complexity: s.complexity, license: s.license, palette: s.palette, ...(s.variantOf ? { variantOf: s.variantOf } : {}) })));
  app.get("/api/node-types", async () => service.nodeTypes());

  // ---- workflows ----
  const revQ = (q: any) => (q?.revision !== undefined ? parse(z.coerce.number().int().min(1), q.revision) : undefined);
  app.get("/api/workflows", async () => service.listWorkflows());
  app.post("/api/workflows", async (req, reply) => reply.status(201).send(service.createWorkflow(req.body)));
  app.post("/api/workflows/import", async (req, reply) => reply.status(201).send(service.importWorkflow(req.body)));
  app.get("/api/workflows/:id", async (req) => service.getWorkflow((req.params as any).id, revQ(req.query)));
  app.patch("/api/workflows/:id", async (req) => service.patchWorkflow((req.params as any).id, req.body));
  app.get("/api/workflows/:id/revisions", async (req) => service.listRevisions((req.params as any).id));
  app.get("/api/workflows/:id/export", async (req, reply) => {
    const { workflow, stripped } = service.exportWorkflow((req.params as any).id, revQ(req.query));
    reply.header("content-disposition", `attachment; filename="${String((workflow as any).name).replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 60)}.workflow.json"`);
    if (stripped.length) reply.header("x-sf-stripped", String(stripped.length));
    return workflow;
  });
  app.post("/api/workflows/:id/validate", async (req) => service.validate((req.params as any).id, revQ({ revision: (req.body as any)?.revision ?? (req.query as any)?.revision })));
  const RunBody = z.object({ revision: z.number().int().min(1).optional(), targets: z.array(z.string()).max(200).optional() }).strict();
  app.post("/api/workflows/:id/runs", async (req, reply) => {
    const b = parse(RunBody, req.body ?? {}); const id = (req.params as any).id; service.getWorkflow(id, b.revision);
    const runId = queue.enqueue(id, b.revision, b.targets ?? []);
    return reply.status(202).send({ runId, status: "queued", workflowId: id, revision: service.runView(runId, false).revision });
  });
  app.get("/api/workflows/:id/runs", async (req) => { service.getWorkflow((req.params as any).id); return service.listRuns((req.params as any).id); });

  // ---- runs ----
  app.get("/api/runs/:id", async (req) => service.runView((req.params as any).id));
  app.get("/api/runs/:id/events", async (req) => {
    const after = parse(z.coerce.number().int().min(0).default(0), (req.query as any)?.after); const events = service.events((req.params as any).id, after);
    return { events, last: events.length ? events[events.length - 1].seq : after, status: service.runView((req.params as any).id, false).status };
  });
  app.get("/api/runs/:id/stream", async (req: FastifyRequest, reply: FastifyReply) => {
    const id = (req.params as any).id; service.runView(id, false);
    let last = parse(z.coerce.number().int().min(0).default(0), (req.query as any)?.after ?? req.headers["last-event-id"]);
    reply.hijack(); const res = reply.raw;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    let closed = false; req.raw.on("close", () => { closed = true; });
    while (!closed) {
      const evs = service.events(id, last); for (const e of evs) { res.write(`id: ${e.seq}\nevent: ${e.kind}\ndata: ${JSON.stringify(e)}\n\n`); last = e.seq; }
      const st = service.runView(id, false).status;
      if (!evs.length && (TERMINAL.has(st) || st === "waiting_approval")) { res.write(`event: end\ndata: ${JSON.stringify({ status: st })}\n\n`); break; }
      if (!evs.length) await new Promise(r => setTimeout(r, 200));
    }
    res.end();
  });
  app.post("/api/runs/:id/cancel", async (req, reply) => { const s = queue.cancel((req.params as any).id); return reply.status(202).send({ runId: (req.params as any).id, status: s }); });
  const ApproveBody = z.object({ nodeId: z.string().min(1), artifactHash: z.string().min(8).max(128), decision: z.enum(["approve", "reject"]), actor: z.string().min(1).max(80) }).strict();
  app.post("/api/runs/:id/approve", async (req, reply) => {
    const id = (req.params as any).id; const b = parse(ApproveBody, req.body); const run = service.runView(id);
    if (run.continuedBy) throw conflict("INVALID_TRANSITION", `run was already continued by ${run.continuedBy}; approve there`, { continuedBy: run.continuedBy });
    const node = run.nodes!.find(n => n.nodeId === b.nodeId); if (!node) throw notFound("node run", `${id}/${b.nodeId}`);
    if (node.status !== "waiting_approval") throw conflict("INVALID_TRANSITION", `node ${b.nodeId} is ${node.status}, not waiting_approval`);
    if (node.artifactHash !== b.artifactHash) throw conflict("STALE_APPROVAL", "artifact hash does not match the artifact currently awaiting approval; review the current artifact", { currentArtifactHash: node.artifactHash });
    // an approval only counts for the graph it reviewed: any param/edge change since this run (layout-only moves excluded by graphHash) makes it stale
    if (b.decision === "approve" && run.graphHash) { const cur = service.validate(run.workflowId).graphHash; if (cur && cur !== run.graphHash) throw conflict("STALE_APPROVAL", "the workflow changed after this run started; the approval would not match what you reviewed. Start a new run and review again.", { runGraphHash: run.graphHash, currentGraphHash: cur }); }
    store.addApproval(id, b.nodeId, b.artifactHash, b.decision, b.actor);
    const continuedRunId = queue.continueRun(id);
    return reply.status(202).send({ runId: id, nodeId: b.nodeId, decision: b.decision, continuedRunId });
  });
  app.get("/api/runs/:id/nodes/:nodeId", async (req) => service.nodeDetail((req.params as any).id, (req.params as any).nodeId));

  // ---- assets (content-addressed, Range supported) ----
  const assetHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const a = service.findAsset((req.params as any).sha); const range = req.headers.range;
    reply.header("accept-ranges", "bytes").header("content-type", a.mime).header("cache-control", "private, max-age=31536000, immutable").header("etag", `"${(req.params as any).sha}"`).header("x-content-type-options", "nosniff");
    let start = 0, end = a.size - 1, status = 200;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!m || (m[1] === "" && m[2] === "")) throw new ApiError(416 as any, "RANGE_NOT_SATISFIABLE", "malformed Range header");
      if (m[1] === "") { const n = Number(m[2]); if (n === 0) { reply.header("content-range", `bytes */${a.size}`); throw new ApiError(416 as any, "RANGE_NOT_SATISFIABLE", "empty suffix range"); } start = Math.max(0, a.size - n); }
      else { start = Number(m[1]); if (m[2] !== "") end = Math.min(Number(m[2]), a.size - 1); }
      if (start > end || start >= a.size) { reply.header("content-range", `bytes */${a.size}`); throw new ApiError(416 as any, "RANGE_NOT_SATISFIABLE", `range not satisfiable for size ${a.size}`); }
      status = 206; reply.header("content-range", `bytes ${start}-${end}/${a.size}`);
    }
    reply.status(status).header("content-length", end - start + 1);
    return reply.send(fs.createReadStream(a.abs, { start, end }));
  };
  app.get("/api/assets/:sha/content", assetHandler);

  // ---- engines (all local and free; no secrets are stored or returned) ----
  app.get("/api/providers", async () => ({ providers: await providerStatuses(loadSettings(dataRoot)), settings: loadSettings(dataRoot) }));
  app.put("/api/providers/settings", async (req) => { const cur = loadSettings(dataRoot); const b: any = req.body ?? {}; const next = parse(Settings, { comfy: { ...cur.comfy, ...(b.comfy ?? {}) }, ollama: { ...cur.ollama, ...(b.ollama ?? {}) } }); return saveSettings(dataRoot, next); });

  // ---- creator ----
  const CreatorOpts = z.object({ finalScale: z.number().min(0.25).max(1).optional(), previewScale: z.number().min(0.25).max(1).optional(), openingSeconds: z.number().min(2).max(15).optional() }).strict();
  // recorded narration upload: raw audio body, saved under <data>/voice/, ffprobe-validated; a rejected file is deleted (only the file this request wrote)
  app.addContentTypeParser(["audio/wav", "audio/x-wav", "audio/wave", "audio/mpeg", "audio/mp3", "audio/mp4", "audio/m4a", "audio/x-m4a", "audio/flac", "audio/ogg", "audio/opus", "audio/aac", "application/octet-stream"], { parseAs: "buffer", bodyLimit: 64 * 1024 * 1024 }, (_r, body, done) => done(null, body));
  app.post("/api/voice/upload", { bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    const buf = req.body as Buffer; if (!Buffer.isBuffer(buf) || buf.length < 100) throw new ApiError(400 as any, "BAD_REQUEST", "send the audio file as the raw request body (content-type audio/*)");
    const ext = path.extname(String((req.query as any).name ?? "")).toLowerCase() || ".wav"; if (!/^\.(wav|mp3|m4a|flac|ogg|opus|aac)$/.test(ext)) throw new ApiError(400 as any, "BAD_REQUEST", "unsupported audio extension (wav mp3 m4a flac ogg opus aac)");
    const dir = path.join(dataRoot, "voice"); fs.mkdirSync(dir, { recursive: true }); const rel = path.join("voice", `rec_${crypto.randomBytes(8).toString("hex")}${ext}`); const abs = path.join(dataRoot, rel);
    fs.writeFileSync(abs, buf, { flag: "wx" });
    try { const info = await probeVoice(abs); return reply.status(201).send({ file: rel.split(path.sep).join("/"), durationSec: +info.durationSec.toFixed(2), codec: info.codec, bytes: buf.length }); }
    catch (e) { fs.rmSync(abs, { force: true }); throw new ApiError(422 as any, "BAD_REQUEST", (e as Error).message); }
  });
  app.post("/api/creator/projects", async (req, reply) => {
    const body: any = req.body ?? {}; let brief = body.brief ?? body; const opts: CreatorOptions = body.options ? parse(CreatorOpts, body.options) : {};
    if (body.scriptEngine === "ollama" && !brief.script) { // local AI script; explicit failure, never a silent fallback to the offline draft
      const st = loadSettings(dataRoot); const model = String(body.ollamaModel || st.ollama.model || "");
      try { const script = await generateScript({ url: st.ollama.url, model, title: String(brief.title ?? ""), idea: String(brief.idea ?? ""), language: brief.language === "ms" ? "ms" : "en", durationSeconds: Number(brief.durationSeconds) });
        brief = { ...brief, script }; opts.scriptSource = `ollama:${model}`; }
      catch (e) { if (e instanceof OllamaError) throw new ApiError(e.code === "NO_MODEL" ? 422 : 502, "SCRIPT_ENGINE_FAILED", e.message, { engine: "ollama", reason: e.code }); throw e; }
    }
    const { projectId, workflowId, revision, heuristic, workflow } = service.createCreatorProject(brief, opts);
    return reply.status(201).send({ projectId, workflowId, revision, heuristic, nodeCount: workflow.nodes.length, openInStudio: `/studio/${workflowId}` });
  });
  app.get("/api/creator/projects/:id", async (req) => service.getCreatorProject((req.params as any).id));
  app.get("/api/creator/projects/:id/publish-defaults", async (req) => service.publishDefaults((req.params as any).id));
  app.get("/api/creator/projects/:id/platform-fit", async (req) => service.platformFit((req.params as any).id));
  app.post("/api/creator/projects/:id/scenes", async (req) => service.editCreatorScenes((req.params as any).id, req.body ?? {}));
  app.patch("/api/creator/projects/:id", async (req) => { const b: any = req.body ?? {}; return service.updateCreatorProject((req.params as any).id, b.brief, parse(z.number().int().min(1), b.expectedRevision)); });

  // ---- publishing (dry-run by default; see docs/spec/PUBLISHING.md) ----
  const live = process.env.STORYFORGE_PUBLISH_LIVE === "1";
  const publishing = o.publishing?.service ?? new PublishingService(o.publishing?.provider ?? createZernioProvider({ liveWrites: live }), { dataRoot, liveWrites: live });
  registerPublishingRoutes(app, { service: publishing });
  registerSeriesRoutes(app, { service, queue, dataRoot });

  // ---- static web UI (if built) ----
  if (o.webDist && fs.existsSync(path.join(o.webDist, "index.html"))) await app.register(fastifyStatic, { root: path.resolve(o.webDist), wildcard: false, index: ["index.html"] });
  await app.ready();
  return { publishing, app, store, service, queue, recovered, close: async () => { await queue.close(); await app.close(); try { publishing.store.close(); } catch { /* already closed */ } } };
}
