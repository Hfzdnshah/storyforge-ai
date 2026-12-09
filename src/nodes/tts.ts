import fs from "node:fs"; import path from "node:path"; import { spawn } from "node:child_process";

/** Local TTS adapter interface. Adapters only shell out to an engine ALREADY installed on this machine; nothing is ever downloaded. */
export interface TtsDetect { engine: string; status: "installed" | "not-installed"; path?: string; version?: string; detail: string }
export interface TtsOptions { voice?: string; wpm?: number; modelPath?: string; signal?: AbortSignal; pathEnv?: string }
export interface TtsAdapter {
  id: string;
  detect(pathEnv?: string): Promise<TtsDetect>;
  /** Synthesize `text` to a WAV file at outWav. Text goes through stdin (never argv). */
  synthesize(text: string, outWav: string, o: TtsOptions): Promise<void>;
}

export function findOnPath(bin: string, pathEnv: string = process.env.PATH ?? ""): string | null {
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) { const f = path.join(dir, bin); try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch {} }
  return null;
}
function exec(bin: string, args: string[], o: { stdin?: string; signal?: AbortSignal; timeoutMs?: number; pathEnv?: string }): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res, rej) => {
    const p = spawn(bin, args, { signal: o.signal, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...(o.pathEnv ? { PATH: o.pathEnv } : {}) } }); let so = "", se = "";
    const t = setTimeout(() => p.kill("SIGKILL"), o.timeoutMs ?? 120000);
    p.stdout.on("data", d => (so = (so + d).slice(-8000))); p.stderr.on("data", d => (se = (se + d).slice(-8000)));
    p.stdin.on("error", () => {}); p.stdin.end(o.stdin ?? "");
    p.on("error", e => { clearTimeout(t); rej(e); }); p.on("close", code => { clearTimeout(t); res({ code: code ?? -1, stdout: so, stderr: se }); });
  });
}
async function detectBin(engine: string, bin: string, versionArgs: string[], pathEnv?: string): Promise<TtsDetect> {
  const p = findOnPath(bin, pathEnv);
  if (!p) return { engine, status: "not-installed", detail: `'${bin}' not found on PATH. Install it locally to enable this adapter (StoryForge never downloads engines or voices).` };
  let version: string | undefined; try { const r = await exec(p, versionArgs, { timeoutMs: 5000, pathEnv }); version = (r.stdout || r.stderr).split("\n")[0]?.trim().slice(0, 120) || undefined; } catch {}
  return { engine, status: "installed", path: p, version, detail: `found at ${p}` };
}
async function runEngine(engine: string, bin: string, args: string[], text: string, outWav: string, o: TtsOptions) {
  const r = await exec(bin, args, { stdin: text, signal: o.signal, pathEnv: o.pathEnv });
  if (r.code !== 0) throw new Error(`${engine} failed (exit ${r.code}): ${r.stderr.slice(-300)}`);
  if (!fs.existsSync(outWav) || fs.statSync(outWav).size < 100) throw new Error(`${engine} produced no audio`);
}

export const espeakAdapter: TtsAdapter = {
  id: "espeak-ng",
  detect: pathEnv => detectBin("espeak-ng", "espeak-ng", ["--version"], pathEnv),
  async synthesize(text, outWav, o) {
    const d = await this.detect(o.pathEnv); if (d.status !== "installed") throw new Error(`TTS engine espeak-ng is not installed: ${d.detail}`);
    const voice = o.voice ?? "en"; if (!/^[A-Za-z0-9+_-]{1,40}$/.test(voice)) throw new Error("invalid espeak voice name");
    await runEngine("espeak-ng", d.path!, ["--stdin", "-v", voice, "-s", String(Math.round(o.wpm ?? 150)), "-w", outWav], text, outWav, o);
  },
};
export const piperAdapter: TtsAdapter = {
  id: "piper",
  detect: pathEnv => detectBin("piper", "piper", ["--version"], pathEnv),
  async synthesize(text, outWav, o) {
    const d = await this.detect(o.pathEnv); if (d.status !== "installed") throw new Error(`TTS engine piper is not installed: ${d.detail}`);
    if (!o.modelPath || !fs.existsSync(o.modelPath)) throw new Error("piper needs params.model: path to an already-present .onnx voice model inside the project data dir (not downloaded automatically)");
    await runEngine("piper", d.path!, ["--model", o.modelPath, "--output_file", outWav], text, outWav, o);
  },
};
export const TTS_ADAPTERS: Record<string, TtsAdapter> = { "espeak-ng": espeakAdapter, piper: piperAdapter };
export const getTtsAdapter = (id: string): TtsAdapter => { const a = TTS_ADAPTERS[id]; if (!a) throw new Error(`unknown TTS engine '${id}'`); return a; };
/** Doctor entry: one status per adapter; 'not-installed' is a normal, non-fatal state. */
export async function ttsDoctor(pathEnv?: string): Promise<TtsDetect[]> { return Promise.all(Object.values(TTS_ADAPTERS).map(a => a.detect(pathEnv))); }
