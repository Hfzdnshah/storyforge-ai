# ComfyUI integration (M3)

Backend-only adapter for a **local** ComfyUI server (default `http://127.0.0.1:8188`, override with `COMFY_URL`).

* `client.ts` ComfyClient: loopback-only (non-loopback needs an owner allowlist: `COMFY_ALLOW_HOSTS` or `services.comfyPolicy.allowHosts`, never workflow JSON), no redirects, timeouts, route allowlist (`/interrupt`, `/free`, queue clear are impossible from this client).
* `graph.ts` `importApiGraph` (API format only; UI-format JSON is refused with export instructions), `validateApiGraph` (missing node types, missing model files, custom/unknown/paid-API nodes denied unless the owner allowlists them in `services.comfyPolicy.allowNodeTypes`), `applyMappings`.
* `job.ts` probe -> validate -> reconcile-or-submit -> wait (WS progress, `/history` authoritative) -> fetch `/view`. `prompt_id` is journaled (fsync) before polling; after a restart the journal entry is reconciled, not resubmitted.
* `nodes.ts` registers `comfy.workflow`, `visual.image_sequence_animation` (CPU Ken-Burns+crossfade, ffmpeg only), `visual.stills_to_scene_assets`.
* `doctor.ts` `comfyDoctorDetail()` for `sf doctor` (read-only probe).

## Importing a graph
In ComfyUI enable Settings > Dev mode options, then Workflow > Export (API). Then:
```ts
const imp = importApiGraph(fs.readFileSync("graph.api.json","utf8"));   // imp.ok / imp.guidance
const { ref } = saveImportedGraph(dataRoot, imp);                       // content-addressed, never executed
```
Use `apiGraphRef: ref` (or inline `apiGraph`) plus `mappings` in a `comfy.workflow` node:
`{ prompt:{nodeId:"6",field:"text"}, negative:{...}, seed:{nodeId:"3",field:"seed"}, width, height, model, image, outputNodeIds:["9"] }`.
Mapping targets must be literal inputs (links are never overwritten). Seed `-1` is resolved once per run. Only `images` outputs of type `output` are exposed.
Before a run call `primeComfyFingerprint(client)` so cache keys carry the live server version + model-option hash (an unprobed node uses a per-process nonce, i.e. never a stale hit).

## Wiring into template B (AI cinematic, no GPU for assembly)
```
Script -> Scene Timeline (tl) ----------------------------+
Style  -> Scene Timeline                                   v
Prompt text -> comfy.workflow (batch_size = scene count) -> visual.stills_to_scene_assets -> core.assemble -> core.mux -> core.media_qa -> export
```
`visual.stills_to_scene_assets` takes `timeline` + `images` and outputs `segments` (SCENE_LIST, frame-exact per scene), replacing `core.render_scenes`. Do not mix its segments with procedural ones in one assemble (stream-copy concat). Captions are not burned in; export the SRT from the timeline. For a plain slideshow use `visual.image_sequence_animation` (IMAGE_LIST -> VIDEO). Template D: `comfy.workflow` alone.

## Tests
`npx vitest run tests/comfy.test.ts` (mock server in `tests/fixtures/comfy/mock-server.ts`). Live, read-only: `STORYFORGE_COMFY_LIVE=1 npx vitest run tests/comfy.live.test.ts`.
