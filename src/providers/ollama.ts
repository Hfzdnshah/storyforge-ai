import { z } from "zod";
import { isLoopbackHost } from "../comfy/client.js";
import { Script } from "../schema/index.js";

export class OllamaError extends Error { constructor(public code: "UNREACHABLE" | "NOT_ALLOWED" | "NO_MODEL" | "BAD_OUTPUT" | "HTTP", message: string) { super(message); } }

/** Local only by default: a non-loopback host needs OLLAMA_ALLOW_HOSTS (owner config), never anything from a project. */
export function checkOllamaUrl(raw: string, allow: string[] = (process.env.OLLAMA_ALLOW_HOSTS ?? "").split(",").map(s => s.trim()).filter(Boolean)): URL {
  let u: URL; try { u = new URL(raw); } catch { throw new OllamaError("NOT_ALLOWED", "Ollama address is not a valid URL"); }
  if (!/^https?:$/.test(u.protocol)) throw new OllamaError("NOT_ALLOWED", "Ollama address must be http(s)");
  if (!isLoopbackHost(u.hostname) && !allow.includes(u.hostname)) throw new OllamaError("NOT_ALLOWED", `Ollama host ${u.hostname} is not this computer. Set OLLAMA_ALLOW_HOSTS to allow it.`);
  return u;
}
async function http(base: URL, p: string, init: RequestInit & { timeoutMs?: number } = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), init.timeoutMs ?? 5000);
  try { const r = await fetch(new URL(p, base), { ...init, signal: ctl.signal, redirect: "error" }); const text = await r.text(); let json: any; try { json = text ? JSON.parse(text) : undefined; } catch { /* non-json */ } return { status: r.status, json, text }; }
  catch (e: any) { throw new OllamaError("UNREACHABLE", e?.name === "AbortError" ? "Ollama did not answer in time" : e?.cause?.code === "ECONNREFUSED" ? `Ollama is not running at ${base.origin}` : `Cannot reach Ollama: ${e?.cause?.code ?? e?.message ?? e}`); }
  finally { clearTimeout(t); }
}

export async function ollamaProbe(url: string): Promise<{ version?: string; models: string[] }> {
  const base = checkOllamaUrl(url); const tags = await http(base, "/api/tags");
  if (tags.status !== 200 || !Array.isArray(tags.json?.models)) throw new OllamaError("HTTP", `Ollama answered ${tags.status} on /api/tags`);
  const v = await http(base, "/api/version").catch(() => undefined);
  return { version: v?.json?.version, models: tags.json.models.map((m: any) => String(m.name)).sort() };
}

const Draft = z.object({ hooks: z.array(z.string()).max(5).default([]), scenes: z.array(z.object({ narration: z.string().trim().min(1).max(600), captionText: z.string().trim().max(600).optional(), visualDescription: z.string().trim().max(600).optional() })).min(2).max(12) });

/** Spread totalFrames across scenes in proportion to narration length (min 1 s each); frames always sum exactly to totalFrames. */
export function allocateFrames(narrations: string[], totalFrames: number, fps = 30): number[] {
  const min = fps; const w = narrations.map(n => Math.max(1, n.split(/\s+/).filter(Boolean).length)); const sum = w.reduce((a, b) => a + b, 0);
  const free = totalFrames - min * narrations.length; if (free < 0) throw new Error("video too short for this many scenes");
  const out = w.map(x => min + Math.floor((x / sum) * free)); out[out.length - 1] += totalFrames - out.reduce((a, b) => a + b, 0); return out;
}
export const draftToScript = (d: z.infer<typeof Draft>, brief: { title: string; language: string; durationSeconds: number }, fps = 30) => {
  const total = brief.durationSeconds * fps; const frames = allocateFrames(d.scenes.map(s => s.narration), total, fps);
  const hooks = d.hooks.length ? d.hooks : [d.scenes[0].narration];
  return Script.parse({ projectId: "creator", revision: 1, title: brief.title, language: brief.language, hooks, selectedHook: 0, totalFrames: total,
    scenes: d.scenes.map((s, i) => ({ id: `s${i + 1}`, order: i, narration: s.narration, captionText: s.captionText || s.narration, visualDescription: s.visualDescription || s.narration, targetFrames: frames[i] })) });
};

/** Writes a script with a local model. Output is validated; one retry on malformed JSON; failures are explicit (never a silent fallback). */
export async function generateScript(o: { url: string; model: string; title: string; idea: string; language: "en" | "ms"; durationSeconds: number; fps?: number; /** extra plain-text context (e.g. a series bible) */ context?: string }) {
  if (!o.model) throw new OllamaError("NO_MODEL", "Pick an Ollama model in Engines first");
  const base = checkOllamaUrl(o.url); const scenes = o.durationSeconds <= 15 ? 5 : o.durationSeconds <= 30 ? 7 : 10; const lang = o.language === "ms" ? "Bahasa Melayu" : "English";
  const system = `You write short vertical-video story scripts. Reply with JSON only: {"hooks":["..."],"scenes":[{"narration":"...","captionText":"...","visualDescription":"..."}]}. Exactly ${scenes} scenes. narration and captionText in ${lang}; narration 8-25 words; captionText a short readable line; visualDescription is an English image prompt describing one still picture (subject, setting, light), no text in the image. Keep a consistent main character across scenes.`;
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await http(base, "/api/chat", { method: "POST", headers: { "content-type": "application/json" }, timeoutMs: 180_000,
      body: JSON.stringify({ model: o.model, stream: false, format: "json", options: { temperature: 0.7 }, messages: [{ role: "system", content: system }, { role: "user", content: `${o.context ? o.context + "\n\n" : ""}Title: ${o.title}\nIdea: ${o.idea}\nTarget length: ${o.durationSeconds} seconds.` }] }) });
    if (r.status === 404) throw new OllamaError("NO_MODEL", `Ollama has no model "${o.model}". Run: ollama pull ${o.model}`);
    if (r.status !== 200) throw new OllamaError("HTTP", `Ollama answered ${r.status}: ${r.text.slice(0, 200)}`);
    last = String(r.json?.message?.content ?? "");
    try { const d = Draft.parse(JSON.parse(last)); return draftToScript(d, { title: o.title, language: o.language, durationSeconds: o.durationSeconds }, o.fps ?? 30); } catch { /* retry once */ }
  }
  throw new OllamaError("BAD_OUTPUT", `The model "${o.model}" did not return a usable script after 2 tries. Try a larger model. Last output: ${last.slice(0, 120)}`);
}
