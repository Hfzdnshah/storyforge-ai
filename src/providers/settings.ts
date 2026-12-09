import fs from "node:fs"; import path from "node:path"; import { z } from "zod";

/** Engine settings. Addresses and model names only: there are NO secrets here, so nothing sensitive can reach the browser. */
export const Settings = z.object({
  comfy: z.object({ url: z.string().url().max(200).default("http://127.0.0.1:8188"), model: z.string().max(200).default("") }).default({}),
  ollama: z.object({ url: z.string().url().max(200).default("http://127.0.0.1:11434"), model: z.string().max(200).default("") }).default({}),
}).strict();
export type Settings = z.infer<typeof Settings>;
const file = (root: string) => path.join(root, "settings.json");

export function loadSettings(root: string): Settings {
  const env = { comfy: { url: process.env.COMFY_URL }, ollama: { url: process.env.OLLAMA_URL } };
  let saved: unknown = {}; try { saved = JSON.parse(fs.readFileSync(file(root), "utf8")); } catch { /* first run */ }
  const s = (saved ?? {}) as any;
  return Settings.parse({ comfy: { ...(env.comfy.url ? { url: env.comfy.url } : {}), ...(s.comfy ?? {}) }, ollama: { ...(env.ollama.url ? { url: env.ollama.url } : {}), ...(s.ollama ?? {}) } });
}
export function saveSettings(root: string, next: unknown): Settings {
  const s = Settings.parse(next); fs.mkdirSync(root, { recursive: true });
  const tmp = `${file(root)}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(s, null, 2)); fs.renameSync(tmp, file(root)); return s;
}
