import { ComfyClient } from "../comfy/client.js"; import { ComfyError } from "../comfy/errors.js";
import { ttsDoctor } from "../nodes/tts.js"; import { run as runCmd } from "../renderer/ffmpeg.js";
import { ollamaProbe, OllamaError } from "./ollama.js"; import type { Settings } from "./settings.js";

export type ProviderState = "ready" | "needs_setup" | "unavailable";
export interface ProviderStatus {
  id: "ffmpeg" | "comfyui" | "ollama" | "tts"; name: string; role: string; state: ProviderState; detail: string; hint?: string;
  /** Always true here: every provider is local and free. Paid cloud nodes are blocked, not offered. */
  free: true; url?: string; models?: string[]; capabilities: Record<string, boolean | string>;
}

export async function providerStatuses(s: Settings, o: { probeTimeoutMs?: number } = {}): Promise<ProviderStatus[]> {
  const [ff, cu, ol, tts] = await Promise.all([ffmpegStatus(), comfyStatus(s, o.probeTimeoutMs), ollamaStatus(s), ttsStatus()]);
  return [ff, cu, ol, tts];
}
async function ffmpegStatus(): Promise<ProviderStatus> {
  const base = { id: "ffmpeg" as const, name: "FFmpeg", role: "Assembles and encodes the final video", free: true as const };
  try { const r = await runCmd("ffmpeg", ["-version"]); const ok = r.code === 0; const ver = r.stdout.split("\n")[0];
    return { ...base, state: ok ? "ready" : "unavailable", detail: ok ? `Found${ver ? ` (${ver.slice(0, 40)})` : ""}` : "FFmpeg was not found", hint: ok ? undefined : "Install FFmpeg and make sure `ffmpeg` is on your PATH.", capabilities: { render: ok, encodeH264: ok } };
  } catch (e: any) { return { ...base, state: "unavailable", detail: String(e?.message ?? e).slice(0, 160), hint: "Install FFmpeg and make sure `ffmpeg` is on your PATH.", capabilities: { render: false } }; }
}
async function comfyStatus(s: Settings, timeoutMs = 3000): Promise<ProviderStatus> {
  const base = { id: "comfyui" as const, name: "ComfyUI", role: "AI images for each scene (free, runs on your computer)", free: true as const, url: s.comfy.url };
  try {
    const p = await new ComfyClient({ baseUrl: s.comfy.url, timeoutMs, heavyTimeoutMs: Math.max(timeoutMs, 8000) }).probe();
    const noModel = p.checkpoints.length === 0; const gpu = p.devices?.[0]?.type;
    return { ...base, state: noModel ? "needs_setup" : "ready", detail: noModel ? `Connected (v${p.version}) but no checkpoint models are installed` : `Connected (v${p.version}), ${p.checkpoints.length} model(s)${gpu ? `, ${gpu}` : ""}`,
      hint: noModel ? "Download a free checkpoint into ComfyUI/models/checkpoints and restart ComfyUI. Check the model's licence before commercial use." : undefined, models: p.checkpoints,
      capabilities: { textToImage: !noModel, paidApiNodes: "blocked", customNodes: "blocked unless allowlisted", gpuDevice: gpu ?? "unknown" } };
  } catch (e: any) { const code = e instanceof ComfyError ? e.code : "UNREACHABLE";
    return { ...base, state: "unavailable", detail: e instanceof ComfyError ? e.message : `Cannot reach ComfyUI: ${String(e?.message ?? e).slice(0, 120)}`, hint: code === "SSRF_BLOCKED" ? "Only this computer is allowed by default. Set COMFY_ALLOW_HOSTS to allow another." : `Start ComfyUI (default ${s.comfy.url}), or change the address below. Videos still render without it using the built-in procedural look.`, capabilities: { textToImage: false } }; }
}
async function ollamaStatus(s: Settings): Promise<ProviderStatus> {
  const base = { id: "ollama" as const, name: "Ollama", role: "Writes scripts with a local language model (free)", free: true as const, url: s.ollama.url };
  try { const p = await ollamaProbe(s.ollama.url); const none = p.models.length === 0;
    return { ...base, state: none ? "needs_setup" : "ready", detail: none ? "Connected but no models are installed" : `Connected${p.version ? ` (v${p.version})` : ""}, ${p.models.length} model(s)`, hint: none ? "Run `ollama pull llama3.2` (free) and refresh." : undefined, models: p.models, capabilities: { scriptWriting: !none, jsonOutput: true } };
  } catch (e: any) { return { ...base, state: "unavailable", detail: e instanceof OllamaError ? e.message : String(e?.message ?? e).slice(0, 140), hint: "Install Ollama (free) and start it. Without it, scripts use the labelled offline draft.", capabilities: { scriptWriting: false } }; }
}
async function ttsStatus(): Promise<ProviderStatus> {
  const d = await ttsDoctor(); const ready = d.filter(x => x.status === "installed");
  return { id: "tts", name: "Local voice (TTS)", role: "Narration voice (free: Piper or eSpeak NG)", free: true, state: ready.length ? "ready" : "needs_setup", detail: ready.length ? `Installed: ${ready.map(r => r.engine).join(", ")}` : "No local voice engine found",
    hint: ready.length ? "Voice-over wiring into Creator videos is not built yet; engines are only detected." : "Install Piper (best quality) or eSpeak NG, both free.", capabilities: Object.fromEntries(d.map(x => [x.engine, x.status === "installed"])) };
}
