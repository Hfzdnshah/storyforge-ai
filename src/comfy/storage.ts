import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto";
import { safeJoin } from "../runtime/assets.js";
import { ComfyError } from "./errors.js";
import { importApiGraph, stableStringify, type ApiGraph, type ImportResult } from "./graph.js";

export interface JobRecord { promptId: string; graphHash: string; baseUrl: string; submittedAt: number; state: "submitted" | "completed" | "cancelled" }
export interface JobJournal { get(key: string): JobRecord | undefined; put(key: string, rec: JobRecord): void; delete(key: string): void }

export class MemoryJournal implements JobJournal {
  m = new Map<string, JobRecord>();
  get(k: string) { return this.m.get(k); } put(k: string, r: JobRecord) { this.m.set(k, r); } delete(k: string) { this.m.delete(k); }
}
/** Durable journal: prompt_id is fsynced to disk before the first poll so a restart reconciles instead of resubmitting. */
export class FileJournal implements JobJournal {
  constructor(private dir: string) {}
  private file(k: string) { return path.join(this.dir, crypto.createHash("sha256").update(k).digest("hex").slice(0, 40) + ".json"); }
  get(k: string): JobRecord | undefined { try { return JSON.parse(fs.readFileSync(this.file(k), "utf8")); } catch { return undefined; } }
  put(k: string, r: JobRecord) {
    fs.mkdirSync(this.dir, { recursive: true }); const f = this.file(k), tmp = `${f}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, "w"); try { fs.writeSync(fd, JSON.stringify(r)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, f);
  }
  delete(k: string) { try { fs.unlinkSync(this.file(k)); } catch {} }
}

/** Store an imported (never executed) API graph content-addressed under <dataRoot>/comfy/graphs. Returns the ref for node params. */
export function saveImportedGraph(dataRoot: string, imp: ImportResult): { ref: string } {
  if (!imp.ok || !imp.graph || !imp.sha256) throw new ComfyError("INVALID_GRAPH", "cannot store a graph that failed import: " + imp.errors.join("; "));
  const ref = `comfy/graphs/${imp.sha256}.json`; const abs = safeJoin(dataRoot, ref);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (!fs.existsSync(abs)) { const tmp = `${abs}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(imp.graph)); fs.renameSync(tmp, abs); }
  return { ref };
}
export function loadStoredGraph(dataRoot: string, ref: string): ApiGraph {
  const m = /^comfy\/graphs\/([a-f0-9]{64})\.json$/.exec(ref); if (!m) throw new ComfyError("INVALID_GRAPH", "bad apiGraphRef");
  const imp = importApiGraph(fs.readFileSync(safeJoin(dataRoot, ref), "utf8"));
  if (!imp.ok || !imp.graph) throw new ComfyError("INVALID_GRAPH", "stored graph invalid: " + imp.errors.join("; "));
  if (crypto.createHash("sha256").update(stableStringify(imp.graph)).digest("hex") !== m[1]) throw new ComfyError("INVALID_GRAPH", "stored graph hash mismatch (file modified)");
  return imp.graph;
}
