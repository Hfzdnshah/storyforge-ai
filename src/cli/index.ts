#!/usr/bin/env node
import fs from "node:fs"; import { DatabaseSync } from "node:sqlite"; import { migrate, schemaState } from "../runtime/migrations.js"; import path from "node:path"; import "../nodes/index.js"; import { ttsDoctor } from "../nodes/tts.js";
import { StudioService } from "../api/service.js"; import { listNodes, validateWorkflow, runWorkflow, RunStore } from "../runtime/index.js"; import { loadStyles } from "../renderer/styles.js"; import { run } from "../renderer/ffmpeg.js"; import { comfyDoctorDetail } from "../comfy/index.js"; import { primeComfyForWorkflow } from "../api/comfyPrime.js";
const argv = process.argv.slice(2); const cmd = argv.slice(0, argv[1] && !argv[1].startsWith("--") ? 2 : 1).join(" ");
const flag = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const dataRoot = path.resolve(flag("data") ?? process.env.STORYFORGE_DATA ?? "data");
const out = (o: unknown, code = 0) => { console.log(JSON.stringify(o, null, 2)); process.exit(code); };
const apiBase = flag("api") ?? process.env.STORYFORGE_API ?? "http://127.0.0.1:4317";
async function apiCall(method: string, p: string, body?: unknown) {
  try { const r = await fetch(apiBase + p, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined }); const j = await r.json().catch(() => ({})); if (!r.ok) out({ httpStatus: r.status, ...j }, 1); return j; }
  catch (e: any) { out({ code: "UNAVAILABLE", message: `API not reachable at ${apiBase} (start it with: npm run api)`, details: String(e.cause?.code ?? e.message) }, 1); }
}
async function main() {
  switch (cmd) {
    case "doctor": { const v = async (b: string, a: string[]) => { try { const r = await run(b, a); return r.stdout.split("\n")[0] || r.stderr.split("\n")[0]; } catch { return null; } };
      const fsr = fs.statfsSync(dataRoot.startsWith("/") && fs.existsSync(dataRoot) ? dataRoot : "."); const ff = await v("ffmpeg", ["-version"]);
      const enc = (await run("ffmpeg", ["-hide_banner", "-encoders"]).catch(() => ({ stdout: "" }))).stdout;
      const comfy = await comfyDoctorDetail({ timeoutMs: 1500 });
      out({ node: process.version, ffmpeg: ff, h264: /libx264/.test(enc), aac: /\saac\s/.test(enc), ffprobe: await v("ffprobe", ["-version"]), freeGB: Math.round(fsr.bavail * fsr.bsize / 1e9), styles: loadStyles().map(s => s.id), nodeTypes: listNodes().length, comfyui: comfy, tts: await ttsDoctor(), zernioTokenConfigured: Boolean(process.env.ZERNIO_API_KEY) }); }
    case "db status": { const f = path.join(dataRoot, "storyforge.db"); if (!fs.existsSync(f)) out({ exists: false, message: "no database yet; it is created (and migrated) the first time StoryForge runs" });
      const db = new DatabaseSync(f, { readOnly: true }); try { const st = schemaState(db); out({ exists: true, ...st, ok: !st.newerThanApp && st.changedAfterApplied.length === 0 }, st.newerThanApp || st.changedAfterApplied.length ? 1 : 0); } finally { db.close(); } }
    case "db migrate": { fs.mkdirSync(dataRoot, { recursive: true }); const db = new DatabaseSync(path.join(dataRoot, "storyforge.db")); db.exec("PRAGMA journal_mode=WAL");
      try { out({ ...migrate(db, { backupDir: path.join(dataRoot, "backups"), log: m => process.stderr.write(m + "\n") }), state: schemaState(db) }); } catch (e: any) { out({ code: e.code ?? "ERROR", message: e.message }, 1); } finally { db.close(); } }
    case "styles list": out(loadStyles().map(s => ({ id: s.id, name: s.name, category: s.category, version: s.version, complexity: s.complexity })));
    case "nodes list": out(listNodes().map(n => ({ type: n.type, label: n.label, category: n.category, inputs: n.inputs, outputs: n.outputs, available: !n.unavailable, unavailable: n.unavailable })));
    case "workflow validate": { const r = validateWorkflow(JSON.parse(fs.readFileSync(flag("file")!, "utf8"))); out({ ok: r.ok, issues: r.issues, order: r.order }, r.ok ? 0 : 1); }
    case "workflow run": {
      const wf = JSON.parse(fs.readFileSync(flag("file")!, "utf8")); const store = new RunStore(dataRoot); store.recoverInterrupted();
      const approvals: any = flag("approvals") ? JSON.parse(fs.readFileSync(flag("approvals")!, "utf8")) : {};
      await primeComfyForWorkflow(wf, m => process.stderr.write(m + "\n")); // non-fatal
      const t0 = Date.now(); const res = await runWorkflow(wf, { dataRoot, store, targets: flag("target") ? [flag("target")!] : undefined, approvals, noCache: argv.includes("--no-cache"), services: { projectRoot: process.cwd(), policy: { requireApprovals: argv.includes("--require-approvals"), requiredGates: 3 } }, log: m => process.stderr.write(m + "\n") });
      out({ runId: res.runId, status: res.status, seconds: (Date.now() - t0) / 1000, nodes: Object.fromEntries(Object.entries(res.nodes).map(([k, v]) => [k, { status: v.status, cacheHit: v.cacheHit, ms: v.ms, error: v.error }])), outputs: res.outputs }, res.status === "succeeded" ? 0 : 1); }
    case "workflow status": { const s = new RunStore(dataRoot); out({ run: s.getRun(flag("run")!), nodes: s.nodeRuns(flag("run")!).map(n => ({ node: n.node_id, status: n.status, error: n.error })) }); }
    case "workflow list": { const svc = new StudioService(new RunStore(dataRoot), dataRoot); out(svc.listWorkflows()); }
    case "workflow import": { const svc = new StudioService(new RunStore(dataRoot), dataRoot); const r = svc.importWorkflow(JSON.parse(fs.readFileSync(flag("file")!, "utf8"))); out({ id: r.workflow.id, revision: r.workflow.revision, stripped: r.stripped, warnings: r.issues.filter(i => i.level === "warning") }); }
    case "workflow export": { const svc = new StudioService(new RunStore(dataRoot), dataRoot); const r = svc.exportWorkflow(flag("workflow")!, flag("revision") ? Number(flag("revision")) : undefined); if (flag("file")) { fs.writeFileSync(flag("file")!, JSON.stringify(r.workflow, null, 2)); out({ file: flag("file"), stripped: r.stripped }); } out(r.workflow); }
    case "workflow cancel": { out(await apiCall("POST", `/api/runs/${flag("run")}/cancel`)); }
    case "workflow approve": { out(await apiCall("POST", `/api/runs/${flag("run")}/approve`, { nodeId: flag("node"), artifactHash: flag("hash"), decision: flag("decision") ?? "approve", actor: flag("actor") ?? process.env.USER ?? "cli-owner" })); }
    case "creator new": { const svc = new StudioService(new RunStore(dataRoot), dataRoot); const b = JSON.parse(fs.readFileSync(flag("brief")!, "utf8")); const r = svc.createCreatorProject(b.brief ?? b, b.options ?? {}); out({ projectId: r.projectId, workflowId: r.workflowId, revision: r.revision, heuristic: r.heuristic }); }
    case "publishing accounts": case "publishing draft": case "publishing approve": case "publishing schedule": case "publishing run": case "publishing status": case "publishing pause": case "publishing reconcile": { const { publishingCli } = await import("../publishing/cli.js"); const r = await publishingCli(argv.slice(1), dataRoot); out(r.body, r.code); }
    default: out({ usage: "doctor | db status|migrate (schema version; migrate makes a safety copy first) | workflow list|import --file F|export --workflow ID [--file F]|cancel --run ID|approve --run ID --node N --hash H [--decision approve|reject] [--actor A] (cancel/approve talk to the running API: --api URL, default http://127.0.0.1:4317) | creator new --brief F | styles list | nodes list | workflow validate|run|status --file F [--target N] [--approvals F.json] [--require-approvals] [--no-cache] [--data DIR]" }, 2);
  }
}
main().catch(e => out({ error: String(e.message ?? e), issues: e.issues }, 1));
