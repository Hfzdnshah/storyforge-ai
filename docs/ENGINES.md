# Local AI engines (all free)

StoryForge renders with FFmpeg alone. These engines are optional upgrades, all running on your computer. Open **Engines** in the sidebar to see status, set addresses and test connections. Nothing here stores or sends API keys; paid ComfyUI "API nodes" and custom nodes are blocked by default.

| Engine | Used for | Setup |
|---|---|---|
| ComfyUI | One AI image per scene (Visuals: "AI images with ComfyUI") | Install ComfyUI (free, GPL-3.0), put a checkpoint in `ComfyUI/models/checkpoints`, start it (default `http://127.0.0.1:8188`). |
| Ollama | AI-written script (Script: "Local AI with Ollama") | Install Ollama, run `ollama pull llama3.2`, keep it running (default `http://127.0.0.1:11434`). |
| Piper / eSpeak NG | Detected only. Voice-over is not wired into Creator videos yet. | Install either; both free. |

Addresses must be this computer unless you set `COMFY_ALLOW_HOSTS` / `OLLAMA_ALLOW_HOSTS`. Env overrides: `COMFY_URL`, `OLLAMA_URL`. Settings file: `<data dir>/settings.json` (addresses and model names only).

## How AI visuals work
- The built-in graph uses core ComfyUI nodes only (checkpoint, text encode, sampler, VAE decode, save), so it needs no custom nodes.
- Per scene prompt = style look + your "main character" text + the scene's visual description (narration if the script is an offline draft).
- Seeds come from the scene id and its "look" counter. Reordering never regenerates; **Regenerate look** changes only that scene. Each image is cached by prompt, seed and settings, so unchanged scenes are never generated again.
- Captions are burned into the video over the AI image (slow zoom and drift).
- "Main character" is prompt-based consistency, not a guarantee. Different seeds can still change the look. Per-character reference images (IP-Adapter or LoRA) are not built in.

## Licences
ComfyUI is free. Models differ: some are non-commercial. Check the licence of the checkpoint before publishing its output. Generated images are stored with a note to that effect.

## Honest status
Implemented and tested against mock ComfyUI and Ollama servers (`tests/engines.test.ts`). **Not verified against a real ComfyUI, GPU or Ollama model.** Run `STORYFORGE_COMFY_LIVE=1 npx vitest run tests/comfy.live.test.ts` once ComfyUI is up, then make a short project with AI visuals.
