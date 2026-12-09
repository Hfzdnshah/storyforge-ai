import crypto from "node:crypto";
import { ComfyError, classifyMessage, hintFor, mapPromptRejection, type ComfyErrorCode } from "./errors.js";
import { comboOptions, stableStringify, validateApiGraph, type ApiGraph, type ValidateOptions } from "./graph.js";

export const DEFAULT_COMFY_URL = "http://127.0.0.1:8188";
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

export interface ComfyClientOptions {
  baseUrl?: string;
  /** Exact non-loopback hostnames the OWNER has explicitly allowed (host policy, never from graph JSON). */
  allowHosts?: string[];
  clientId?: string;
  timeoutMs?: number;          // per ordinary request
  heavyTimeoutMs?: number;     // /object_info, /view, uploads
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}

export function isLoopbackHost(h: string): boolean {
  const host = h.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return !!m && Number(m[1]) === 127 && m.slice(1).every(x => Number(x) <= 255);
}
/** Validate and normalize a base URL (SSRF guard). */
export function checkBaseUrl(raw: string, allowHosts: string[] = []): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new ComfyError("SSRF_BLOCKED", `invalid ComfyUI URL: ${raw}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ComfyError("SSRF_BLOCKED", `protocol ${u.protocol} not allowed`);
  if (u.username || u.password) throw new ComfyError("SSRF_BLOCKED", "credentials in URL are not allowed");
  if (!isLoopbackHost(u.hostname) && !allowHosts.map(h => h.toLowerCase()).includes(u.hostname.toLowerCase()))
    throw new ComfyError("SSRF_BLOCKED", `host ${u.hostname} is not loopback and not in the owner allowlist; refusing`, undefined, "Set an explicit allowlist in host/owner config (not in the workflow) to use a remote ComfyUI.");
  u.pathname = u.pathname.replace(/\/+$/, ""); u.search = ""; u.hash = "";
  return u;
}

export interface ProbeResult {
  baseUrl: string; version: string; pythonVersion?: string; devices: Array<{ name: string; type: string; vramTotal?: number; vramFree?: number }>;
  nodeTypes: string[]; objectInfo: Record<string, any>;
  /** "Class.input" -> installed options, for every combo input whose name looks like a model/file selector */
  models: Record<string, string[]>; checkpoints: string[];
  fingerprint: string;
}
export interface QueueState { running: string[]; pending: string[] }
export interface HistoryEntry { prompt?: any[]; outputs?: Record<string, any>; status?: { status_str?: string; completed?: boolean; messages?: any[] } }
export interface OutputFile { nodeId: string; filename: string; subfolder: string; type: string; mime: string; bytes: Buffer; sha256: string; width?: number; height?: number }
export interface Progress { value: number; max: number; node?: string; fraction: number }
export type CancelResult = { status: "cancelled_pending" | "running_not_cancellable" | "not_owned" | "not_found_or_finished"; note: string };

export class ComfyClient {
  readonly base: URL; readonly clientId: string; readonly owned = new Set<string>();
  private o: Required<Pick<ComfyClientOptions, "timeoutMs" | "heavyTimeoutMs" | "maxResponseBytes">>; private f: typeof fetch;
  constructor(opts: ComfyClientOptions = {}) {
    this.base = checkBaseUrl(opts.baseUrl ?? DEFAULT_COMFY_URL, opts.allowHosts);
    this.clientId = opts.clientId ?? crypto.randomUUID();
    this.o = { timeoutMs: opts.timeoutMs ?? 10_000, heavyTimeoutMs: opts.heavyTimeoutMs ?? 60_000, maxResponseBytes: opts.maxResponseBytes ?? 128 * 1024 * 1024 };
    this.f = opts.fetchImpl ?? fetch;
  }
  get prefix() { return this.base.pathname === "/" ? "" : this.base.pathname.replace(/\/+$/, ""); }
  get baseUrl() { return this.base.origin + this.prefix; }

  // ---- low level ----
  private route(method: string, path: string, body?: unknown) {
    const ok = (method === "GET" && (/^\/(system_stats|object_info|queue|view)$/.test(path) || /^\/history\/[A-Za-z0-9-]{8,64}$/.test(path)))
      || (method === "POST" && (path === "/prompt" || path === "/upload/image" || (path === "/queue" && this.isDeleteBody(body))));
    if (!ok) throw new ComfyError("FORBIDDEN_ROUTE", `${method} ${path} is not permitted by StoryForge (never interrupt, free, or clear a shared server)`);
  }
  private isDeleteBody(b: any) { return b && typeof b === "object" && Array.isArray(b.delete) && b.delete.length > 0 && Object.keys(b).every(k => k === "delete") && b.delete.every((x: unknown) => typeof x === "string"); }
  private mapNetErr(e: any, what: string): ComfyError {
    if (e instanceof ComfyError) return e;
    const code = e?.cause?.code ?? e?.code;
    if (e?.name === "TimeoutError" || e?.name === "AbortError" && !e?.cause) return new ComfyError("TIMEOUT", `${what}: timed out`, undefined, "Is ComfyUI busy or hung?");
    if (code === "ECONNREFUSED") return new ComfyError("CONNECTION_REFUSED", `ComfyUI is not reachable at ${this.baseUrl} (connection refused)`, { code }, hintFor("CONNECTION_REFUSED"));
    if (code === "ECONNRESET" || code === "UND_ERR_SOCKET" || code === "EPIPE") return new ComfyError("UNREACHABLE", `${what}: connection dropped (${code})`, { code });
    return new ComfyError("UNREACHABLE", `${what}: ${e?.cause?.message ?? e?.message ?? e} (${code ?? "no code"})`, { code });
  }
  private async req(method: "GET" | "POST", path: string, o: { query?: Record<string, string>; json?: unknown; form?: FormData; heavy?: boolean; signal?: AbortSignal; raw?: boolean; okStatuses?: number[] } = {}): Promise<{ status: number; text?: string; json?: any; bytes?: Buffer; headers: Headers }> {
    this.route(method, path, o.json);
    const url = new URL(this.base.origin + this.prefix + path);
    if (o.query) for (const [k, v] of Object.entries(o.query)) url.searchParams.set(k, v);
    if (url.origin !== this.base.origin) throw new ComfyError("SSRF_BLOCKED", "request origin mismatch");
    const timeout = AbortSignal.timeout(o.heavy ? this.o.heavyTimeoutMs : this.o.timeoutMs);
    const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
    let r: Response;
    try {
      r = await this.f(url, { method, redirect: "manual", signal, headers: o.json !== undefined ? { "content-type": "application/json" } : undefined, body: o.json !== undefined ? JSON.stringify(o.json) : o.form });
    } catch (e: any) { if (o.signal?.aborted) throw new ComfyError("CANCELLED", "request cancelled"); throw this.mapNetErr(e, `${method} ${path}`); }
    if (r.status >= 300 && r.status < 400) { try { await r.body?.cancel(); } catch {} throw new ComfyError("REDIRECT_BLOCKED", `${method} ${path} returned redirect ${r.status}; redirects are never followed`); }
    const len = Number(r.headers.get("content-length") ?? 0);
    if (len > this.o.maxResponseBytes) { try { await r.body?.cancel(); } catch {} throw new ComfyError("MALFORMED_RESPONSE", `response too large (${len} bytes)`); }
    let buf: Buffer;
    try { buf = Buffer.from(await r.arrayBuffer()); } catch (e: any) { throw this.mapNetErr(e, `${method} ${path} body`); }
    if (buf.length > this.o.maxResponseBytes) throw new ComfyError("MALFORMED_RESPONSE", "response too large");
    if (o.raw) return { status: r.status, bytes: buf, headers: r.headers };
    const text = buf.toString("utf8"); let json: any;
    if (text.length) { try { json = JSON.parse(text); } catch { if (r.ok || r.status === 400) throw new ComfyError("MALFORMED_RESPONSE", `${method} ${path}: response is not valid JSON`, { snippet: text.slice(0, 200) }); } }
    return { status: r.status, text, json, headers: r.headers };
  }
  private httpFail(path: string, r: { status: number; json?: any; text?: string }): never {
    const t = r.json?.error?.message ?? r.json?.error ?? r.text?.slice(0, 200) ?? "";
    throw new ComfyError("HTTP_ERROR", `ComfyUI ${path} failed with HTTP ${r.status}: ${typeof t === "string" ? t : JSON.stringify(t)}`.slice(0, 500), { status: r.status });
  }

  // ---- probe ----
  async systemStats() {
    const r = await this.req("GET", "/system_stats"); if (r.status !== 200 || !r.json || typeof r.json !== "object") this.httpFail("/system_stats", r);
    return r.json as any;
  }
  async probe(): Promise<ProbeResult> {
    const stats = await this.systemStats();
    const oi = await this.req("GET", "/object_info", { heavy: true });
    if (oi.status !== 200) this.httpFail("/object_info", oi);
    if (!oi.json || typeof oi.json !== "object" || Array.isArray(oi.json)) throw new ComfyError("MALFORMED_RESPONSE", "/object_info is not an object");
    const objectInfo = oi.json as Record<string, any>; const models: Record<string, string[]> = {};
    for (const [cls, info] of Object.entries<any>(objectInfo)) {
      const req = { ...(info?.input?.required ?? {}), ...(info?.input?.optional ?? {}) };
      for (const [f, spec] of Object.entries(req)) { if (!/(_name|model|ckpt)/i.test(f)) continue; const opts = comboOptions(spec); if (opts) models[`${cls}.${f}`] = opts; }
    }
    const checkpoints = [...new Set(Object.entries(models).filter(([k]) => /\.ckpt_name$/.test(k)).flatMap(([, v]) => v))].sort();
    const version = String(stats?.system?.comfyui_version ?? "unknown");
    return {
      baseUrl: this.baseUrl, version, pythonVersion: stats?.system?.python_version,
      devices: (Array.isArray(stats?.devices) ? stats.devices : []).map((d: any) => ({ name: String(d.name), type: String(d.type), vramTotal: d.vram_total, vramFree: d.vram_free })),
      nodeTypes: Object.keys(objectInfo).sort(), objectInfo, models, checkpoints,
      fingerprint: sha(version + "|" + stableStringify(models)).slice(0, 24),
    };
  }
  validateApiGraph(graph: unknown, probe: Pick<ProbeResult, "objectInfo">, opts?: ValidateOptions) { return validateApiGraph(graph, probe.objectInfo, opts); }

  // ---- submit ----
  async submit(graph: ApiGraph, opts: { onSubmitted?: (promptId: string) => void | Promise<void> } = {}): Promise<{ promptId: string; number?: number }> {
    const r = await this.req("POST", "/prompt", { json: { prompt: graph, client_id: this.clientId } });
    if (r.status === 400 || (r.json && r.json.node_errors && Object.keys(r.json.node_errors).length && r.status !== 200)) throw mapPromptRejection(r.json);
    if (r.status !== 200) this.httpFail("/prompt", r);
    const id = r.json?.prompt_id; if (typeof id !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new ComfyError("MALFORMED_RESPONSE", "POST /prompt returned no valid prompt_id");
    if (r.json.node_errors && Object.keys(r.json.node_errors).length) throw mapPromptRejection(r.json);
    this.owned.add(id);
    await opts.onSubmitted?.(id); // persist externalJobId BEFORE any polling
    return { promptId: id, number: r.json.number };
  }
  /** Re-adopt a prompt id recovered from the journal after a restart. */
  adopt(promptId: string) { this.owned.add(promptId); }

  // ---- history/queue ----
  async history(promptId: string): Promise<HistoryEntry | undefined> {
    const r = await this.req("GET", `/history/${promptId}`);
    if (r.status === 404) return undefined;
    if (r.status !== 200) this.httpFail("/history", r);
    if (!r.json || typeof r.json !== "object" || Array.isArray(r.json)) throw new ComfyError("MALFORMED_RESPONSE", "/history is not an object");
    const e = r.json[promptId]; if (e === undefined) return undefined;
    if (!e || typeof e !== "object") throw new ComfyError("MALFORMED_RESPONSE", "history entry malformed");
    return e as HistoryEntry;
  }
  async queue(): Promise<QueueState> {
    const r = await this.req("GET", "/queue"); if (r.status !== 200) this.httpFail("/queue", r);
    const ids = (a: unknown) => (Array.isArray(a) ? a : []).map((x: any) => (Array.isArray(x) ? String(x[1]) : "")).filter(Boolean);
    if (!r.json || typeof r.json !== "object") throw new ComfyError("MALFORMED_RESPONSE", "/queue malformed");
    return { running: ids(r.json.queue_running), pending: ids(r.json.queue_pending) };
  }

  // ---- completion ----
  /** Waits using /ws for progress only; completion is decided by GET /history/{id}. Survives WS drops. */
  async waitForCompletion(promptId: string, o: { signal?: AbortSignal; timeoutMs?: number; pollMs?: number; lostGraceMs?: number; onProgress?: (p: Progress) => void; webSocket?: boolean } = {}): Promise<HistoryEntry> {
    const pollMs = o.pollMs ?? 1000, deadline = Date.now() + (o.timeoutMs ?? 30 * 60_000), grace = o.lostGraceMs ?? 20_000;
    let wake: (() => void) | undefined; const poke = () => wake?.();
    let ws: WebSocket | undefined; let closed = false; let reconnects = 0;
    const connect = () => {
      if (closed || o.webSocket === false || typeof WebSocket === "undefined") return;
      try {
        const u = new URL(this.base.origin.replace(/^http/, "ws") + this.prefix + "/ws"); u.searchParams.set("clientId", this.clientId);
        ws = new WebSocket(u.toString());
        ws.onmessage = ev => {
          if (typeof ev.data !== "string") return;
          let m: any; try { m = JSON.parse(ev.data); } catch { return; }
          const d = m?.data; if (!d || (d.prompt_id && d.prompt_id !== promptId)) return;
          if (m.type === "progress" && typeof d.value === "number" && typeof d.max === "number" && d.max > 0) o.onProgress?.({ value: d.value, max: d.max, node: d.node, fraction: Math.min(1, d.value / d.max) });
          if (m.type === "execution_error" || m.type === "execution_success" || m.type === "execution_interrupted" || (m.type === "executing" && d.node === null)) poke();
        };
        ws.onclose = () => { if (!closed && reconnects++ < 20) setTimeout(connect, Math.min(5000, 250 * reconnects)); };
        ws.onerror = () => { /* polling remains authoritative */ };
      } catch { /* ignore */ }
    };
    connect();
    let lastSeen = Date.now(); let transientFails = 0;
    try {
      for (;;) {
        if (o.signal?.aborted) throw new ComfyError("CANCELLED", "wait cancelled");
        if (Date.now() > deadline) throw new ComfyError("TIMEOUT", `timed out waiting for prompt ${promptId}; the job may still be running on the server`);
        try {
          const h = await this.history(promptId);
          if (h) {
            const st = h.status;
            if (st?.status_str === "error" || (Array.isArray(st?.messages) && st!.messages!.some((m: any) => m?.[0] === "execution_error"))) throw this.executionError(h);
            if (st?.completed === false) { lastSeen = Date.now(); }
            else return h;
          } else {
            const q = await this.queue();
            if (q.running.includes(promptId) || q.pending.includes(promptId)) lastSeen = Date.now();
            else if (Date.now() - lastSeen > grace) throw new ComfyError("JOB_LOST", `prompt ${promptId} is in neither history nor queue (server restarted or history purged?)`, undefined, "Re-run the node; StoryForge will not silently resubmit an ambiguous job.");
          }
          transientFails = 0;
        } catch (e) {
          if (e instanceof ComfyError && (e.code === "UNREACHABLE" || e.code === "CONNECTION_REFUSED" || e.code === "TIMEOUT") && ++transientFails < 30 && Date.now() < deadline) { /* server hiccup; retry */ }
          else throw e;
        }
        await new Promise<void>(res => { const t = setTimeout(res, pollMs); wake = () => { clearTimeout(t); res(); }; o.signal?.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true }); });
        wake = undefined;
      }
    } finally { closed = true; try { ws?.close(); } catch {} }
  }
  private executionError(h: HistoryEntry): ComfyError {
    const m = (h.status?.messages ?? []).find((x: any) => x?.[0] === "execution_error")?.[1] ?? {};
    const text = `${m.exception_type ?? ""} ${m.exception_message ?? ""}`.trim() || "execution failed";
    const code: ComfyErrorCode = classifyMessage(text) === "OUT_OF_MEMORY" ? "OUT_OF_MEMORY" : "EXECUTION_ERROR";
    return new ComfyError(code, `ComfyUI execution failed at node ${m.node_id ?? "?"} (${m.node_type ?? "?"}): ${text}`.slice(0, 800), { node_id: m.node_id, node_type: m.node_type }, hintFor(code));
  }

  // ---- outputs ----
  async fetchOutputs(promptId: string, entry: HistoryEntry, o: { outputNodeIds: string[]; allowTemp?: boolean; maxBytes?: number }): Promise<{ files: OutputFile[]; skipped: Array<{ nodeId: string; reason: string }> }> {
    if (Array.isArray(entry.prompt) && entry.prompt[1] !== undefined && entry.prompt[1] !== promptId) throw new ComfyError("STALE_OUTPUT", `history entry is for prompt ${entry.prompt[1]}, expected ${promptId}`);
    const outs = entry.outputs; if (!outs || typeof outs !== "object") throw new ComfyError("NO_OUTPUT", "history entry has no outputs");
    const files: OutputFile[] = []; const skipped: Array<{ nodeId: string; reason: string }> = []; let missing = 0, listed = 0;
    for (const nodeId of o.outputNodeIds) {
      const out = (outs as any)[nodeId]; if (!out || typeof out !== "object") { skipped.push({ nodeId, reason: "node produced no output (cached with no result, or not an output node)" }); continue; }
      for (const [kind, arr] of Object.entries<any>(out)) {
        if (!Array.isArray(arr)) continue;
        if (kind !== "images") { skipped.push({ nodeId, reason: `output kind "${kind}" not supported (only images are exposed)` }); continue; }
        for (const f of arr) {
          const filename = String(f?.filename ?? ""), subfolder = String(f?.subfolder ?? ""), type = String(f?.type ?? "");
          if (!filename || /[\\/]/.test(filename) || filename.includes("..") || filename.includes("\0")) throw new ComfyError("BAD_OUTPUT", `unsafe output filename "${filename}"`);
          if (subfolder && (subfolder.startsWith("/") || /(^|[\\/])\.\.([\\/]|$)/.test(subfolder) || /^[A-Za-z]:/.test(subfolder) || subfolder.includes("\0"))) throw new ComfyError("BAD_OUTPUT", `unsafe output subfolder "${subfolder}"`);
          if (type !== "output" && !(o.allowTemp && type === "temp")) { skipped.push({ nodeId, reason: `output type "${type}" skipped (only "output" is retained)` }); continue; }
          listed++;
          const r = await this.req("GET", "/view", { query: { filename, subfolder, type }, heavy: true, raw: true });
          if (r.status === 404) { missing++; continue; }
          if (r.status !== 200 || !r.bytes) this.httpFail("/view", { status: r.status });
          const ct = r.headers.get("content-type") ?? ""; const cl = r.headers.get("content-length");
          if (cl !== null && Number(cl) !== r.bytes.length) throw new ComfyError("BAD_OUTPUT", `size mismatch for ${filename}: header ${cl}, got ${r.bytes.length}`);
          if (r.bytes.length === 0 || r.bytes.length > (o.maxBytes ?? 64 * 1024 * 1024)) throw new ComfyError("BAD_OUTPUT", `${filename}: bad size ${r.bytes.length}`);
          const img = sniffImage(r.bytes); if (!img) throw new ComfyError("BAD_OUTPUT", `${filename}: bytes are not a recognized image (content-type ${ct})`);
          if (!/^image\//.test(ct) && ct !== "application/octet-stream") throw new ComfyError("BAD_OUTPUT", `${filename}: unexpected content-type ${ct}`);
          files.push({ nodeId, filename, subfolder, type, mime: img.mime, bytes: r.bytes, sha256: crypto.createHash("sha256").update(r.bytes).digest("hex"), width: img.width, height: img.height });
        }
      }
    }
    if (listed > 0 && missing === listed) throw new ComfyError("STALE_OUTPUT", "history lists output files that no longer exist on the server (deleted or stale history)");
    if (!files.length) throw new ComfyError("NO_OUTPUT", `no image outputs retrieved from nodes ${o.outputNodeIds.join(",")}${skipped.length ? ` (${skipped.map(s => s.reason).join("; ")})` : ""}`);
    return { files, skipped };
  }

  // ---- upload ----
  async uploadImage(bytes: Buffer, filename: string, o: { overwrite?: boolean; subfolder?: string } = {}): Promise<{ name: string; subfolder: string; type: string }> {
    const img = sniffImage(bytes); if (!img) throw new ComfyError("BAD_OUTPUT", "uploadImage: not a recognized image");
    const safe = (filename.split(/[\\/]/).pop() ?? "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(-120) || "upload.png";
    const form = new FormData(); form.append("image", new Blob([new Uint8Array(bytes)], { type: img.mime }), safe); form.append("type", "input"); form.append("overwrite", o.overwrite ? "true" : "false");
    if (o.subfolder) { if (!/^[A-Za-z0-9_-]+$/.test(o.subfolder)) throw new ComfyError("BAD_OUTPUT", "bad subfolder"); form.append("subfolder", o.subfolder); }
    const r = await this.req("POST", "/upload/image", { form, heavy: true });
    if (r.status !== 200 || typeof r.json?.name !== "string") this.httpFail("/upload/image", r);
    return { name: r.json.name, subfolder: String(r.json.subfolder ?? ""), type: String(r.json.type ?? "input") };
  }

  // ---- cancel ----
  /** Deletes ONLY an exact pending prompt this client owns. Never interrupts or clears. */
  async cancelOwned(promptId: string): Promise<CancelResult> {
    if (!this.owned.has(promptId)) return { status: "not_owned", note: "prompt was not submitted by this StoryForge run; left untouched" };
    const q = await this.queue();
    if (q.pending.includes(promptId)) {
      const r = await this.req("POST", "/queue", { json: { delete: [promptId] } });
      if (r.status !== 200) this.httpFail("/queue", r);
      const after = await this.queue();
      if (!after.pending.includes(promptId) && !after.running.includes(promptId)) return { status: "cancelled_pending", note: "removed the pending prompt from the ComfyUI queue" };
      return { status: "running_not_cancellable", note: "prompt started running before it could be removed; it cannot be safely cancelled without interrupting the shared server" };
    }
    if (q.running.includes(promptId)) return { status: "running_not_cancellable", note: "prompt is running on ComfyUI; StoryForge will not call /interrupt on a shared server. It may still be consuming the GPU until it finishes." };
    return { status: "not_found_or_finished", note: "prompt is not in the queue (already finished or gone)" };
  }
}

export function sniffImage(b: Buffer): { mime: string; width?: number; height?: number } | undefined {
  if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg" };
  if (b.length > 12 && b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP") return { mime: "image/webp" };
  return undefined;
}
