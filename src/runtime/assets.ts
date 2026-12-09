import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto";
import type { AssetRef } from "../schema/index.js";

export function safeJoin(root: string, rel: string): string {
  const abs = path.resolve(root, rel);
  const r = path.resolve(root);
  if (abs !== r && !abs.startsWith(r + path.sep)) throw new Error(`path escapes data root: ${rel}`);
  return abs;
}
export function sha256File(p: string): Promise<string> {
  return new Promise((res, rej) => { const h = crypto.createHash("sha256"); fs.createReadStream(p).on("data", d => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej); });
}
export async function storeFile(root: string, src: string, o: { mime: string; ext?: string; width?: number; height?: number; durationMs?: number; fps?: number; origin?: string; license?: string; meta?: Record<string, unknown>; move?: boolean }): Promise<AssetRef> {
  const sha = await sha256File(src); const size = fs.statSync(src).size;
  const ext = (o.ext ?? path.extname(src).slice(1)) || "bin";
  const rel = path.join("artifacts", sha.slice(0, 2), `${sha}.${ext}`);
  const dest = safeJoin(root, rel);
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.copyFileSync(src, tmp); fs.renameSync(tmp, dest);
  }
  if (o.move && path.resolve(src) !== dest) { try { fs.unlinkSync(src); } catch {} }
  return { kind: "asset", id: sha, path: rel, sha256: sha, size, mime: o.mime, width: o.width, height: o.height, durationMs: o.durationMs, fps: o.fps, origin: o.origin ?? "generated", license: o.license ?? "project-owned", meta: o.meta };
}
export async function assetIntact(root: string, a: AssetRef): Promise<boolean> {
  try { const p = safeJoin(root, a.path); if (fs.statSync(p).size !== a.size) return false; return (await sha256File(p)) === a.sha256; } catch { return false; }
}
export function collectAssets(v: unknown, out: AssetRef[] = []): AssetRef[] {
  if (Array.isArray(v)) v.forEach(x => collectAssets(x, out));
  else if (v && typeof v === "object") { if ((v as any).kind === "asset" && (v as any).sha256) out.push(v as AssetRef); else Object.values(v).forEach(x => collectAssets(x, out)); }
  return out;
}
