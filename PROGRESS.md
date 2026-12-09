# StoryForge AI V3 — PROGRESS

Environment actually used: Linux cloud container (4 vCPU, 15 GB RAM, Node 22.23, FFmpeg 6.1.1 with libx264+aac, no GPU, **no ComfyUI reachable**, no TTS installed). The owner's Windows machine, local ComfyUI and Zernio account were NOT inspectable from here; anything touching them is marked `unverified-on-owner-machine`.

## Verified milestones
### M0 — scaffold, contracts, doctor ✅
- Layout deviation (documented): single npm package with `src/{schema,runtime,nodes,renderer,cli}` instead of multi-package workspaces; module boundaries identical, split later if needed.
- Graph library choice for M2 UI: React Flow (MIT) — to be verified when UI lands.
- `npm run sf -- doctor` → JSON of node/ffmpeg/h264/aac/disk/ComfyUI reachability (ECONNREFUSED here)/Zernio token presence.
### M1 — graph CLI renders real 30 s 1080x1920 MP4 ✅
- Command: `npm run sf -- workflow run --file tests/fixtures/m1-render.workflow.json`
- Output: `data/exports/last-lantern-m1/` (MP4, SRT, cover PNG, contact sheet, QA JSON, manifest).
- Independent proof (ffprobe): h264 yuv420p 1080x1920 30fps, 900 frames, AAC 44.1k stereo, container 30.000 s; `ffmpeg -v error -xerror -f null -` decode: 0 errors; QA: 10/10 checks pass (peak -30.1 dB).
- Wall time (4 vCPU, no GPU): ~38 s cold render, 0.37 s fully cached rerun. Partial rerender: editing scene 3 caption re-rendered only s3 (s1,s2,s4,s5 segment-cache hits).
- Engine: typed DAG validation, topological scheduling, bounded concurrency (heavy nodes serialized), content-hash node cache + per-scene segment cache, SQLite (`node:sqlite`) run/node_run/run_event/cache/approval tables, restart recovery, cancellation, approval nodes bound to artifact hash, policy gate against approval bypass.
- Tests: `npm test` → 25 passing (cycle, type mismatch, missing input, duplicate id, cardinality, >200 nodes, topo order, branching, cache hit, descendant-only invalidation, layout-hash invariance, failure blocking, cancellation, event monotonicity, restart recovery, path traversal, timeline math, caption overlap/coverage, stale approval, approval bypass policy).

### Delegated modules (built by subagents; orchestrator re-ran `tsc` + full suite: see counts below)
- **Styles SF02 Midnight Dossiers, SF03 Circuit Chalk, SF04 Tiny Clay Town** (`src/renderer/sf0[234].ts`, `scripts/preview-styles.ts`): 10-29 ms/frame at 1080x1920; 2 s 540x960 render passes ffprobe+decode per style. NOT verified: full-length 1080x1920 render of SF02-04; mid-animation visual glitches.
- **M2 backend** (`src/api`, `src/creator`): all NODE_STUDIO §8 routes except ComfyUI/publishing wiring, persistent single-worker queue, revision-bound approvals, Range assets, creator template A with 4 approval gates. `npm run api` (127.0.0.1:4317). NOT verified: mid-render cancel end-to-end, full-scale creator run, any web UI (**no UI exists yet**).
- **M3 ComfyUI bridge** (`src/comfy`): client, graph validator, owned-only cancel (never /interrupt), CPU `visual.image_sequence_animation`, 27 mock-server tests, E2E mock image -> real MP4. **NOT verified against a real ComfyUI** (none reachable here; docs.comfy.org blocked, routes coded from knowledge). Live test gated: `STORYFORGE_COMFY_LIVE=1`.
- **M5 publishing** (`src/publishing`): provider interface, Zernio HTTP adapter, mock provider, consent/idempotency/dedupe/reconcile, calendar, metadata, 9 nodes, routes, CLI (dry-run default; live writes need `STORYFORGE_PUBLISH_LIVE=1` + `--live` + consent). 61 mock tests. **No post/upload/cancel ever made on any platform.** Read-only account listing showed TikTok connected, no Instagram/YouTube connected.
- Orchestrator fixes: EPIPE crash on mid-render cancel; `stable()` now ignores undefined keys (double-approval bug).

### Session 2 (verified by orchestrator re-run: tsc clean; `npx vitest run` 172 passed / 4 skipped; M1 render re-run: h264 1080x1920 900 frames, AAC, 30.000 s, 0 decode errors)
- **Web UI** (`web/`, Vite+React+@xyflow/react, MIT): Node Studio + Creator Mode. `npm --prefix web install`, `npm run web:build`, `npm run e2e` -> 11 steps pass (chromium only, ~13 s): 4 approval gates, stale-hash 409, Range 206, dry-run publish, cache hits on rerun, type-checked connect, autosave, undo/redo. NOT verified: `web:dev` vite proxy, other browsers, node collapse/groups/annotations/library UI (not built).
- **API/CLI wiring**: publishing routes served (dry-run unless `STORYFORGE_PUBLISH_LIVE=1`); doctor uses `comfyDoctorDetail` and reports TTS status; `primeComfyFingerprint` before comfy runs (non-fatal if unreachable); `doctor --data X` arg bug fixed; API `webDist` now `web/dist`. Mock-only.
- **Voice**: `voice.import|tts_local|align_captions|mix` + espeak-ng/piper adapters (doctor: not-installed here; tests use a fake engine). Captions with voice are labelled `measured-*` but spread by word count over the speech window, not per-word aligned. No fixture/template uses voice yet.
- **Docs/scripts**: README.md and `scripts/windows/*.ps1` written; PowerShell scripts NEVER parsed or run (no pwsh here).

### Session 3 (orchestrator-verified)
- Baseline: `npm ci`; tsc clean; vitest 172 passed / 4 skipped.
- **Full-size SF02/SF03/SF04 renders** (m1 fixture with `styleId` swapped; 30 s, 5 scenes): each ffprobe = h264 yuv420p 1080x1920 30fps, 900 frames, AAC 44.1k stereo, 30.000 s; `ffmpeg -xerror -f null -` decode 0 errors; QA 10/10 pass. Wall time cold: SF02 47 s, SF03 40 s, SF04 24 s. Contact sheets eyeballed: scene motifs and captions render coherently, no visible glitches at the 10 sampled frames. NOT verified: every frame visually; a full-scale Creator run.

- **Voice fixture** `tests/fixtures/m1-voice.workflow.json` (m1 + `voice.tts_local` espeak-ng en-us 150 wpm -> `voice.align_captions` -> `voice.mix` over the bed). espeak-ng 1.51 apt-installed in the container (not persistent). `npm run sf -- workflow run --file tests/fixtures/m1-voice.workflow.json` -> `data/exports/last-lantern-voice/`: ffprobe h264 1080x1920 900 frames, AAC, 30.000 s; decode 0 errors; QA 10/10; audio mean -18.9 dB vs -39.7 dB bed-only (speech present, peak -0.3 dB); captions re-timed to TTS scene durations (manifest `measured-from-tts-scene-durations`). NOT verified: intelligibility by ear, per-word alignment (still per-scene), piper, Malay voice, Creator template with voice.

- **Script generator** (`src/creator/scriptgen.ts`): Anthropic Messages API adapter, prompt with untrusted-idea fencing, JSON extraction, validation + one corrective retry, normalisation (exactly 5 scenes, forced motif arc, exact frame budget, caption <=110 chars). Gated: needs `ANTHROPIC_API_KEY` AND `STORYFORGE_LLM_LIVE=1`; otherwise 503, no silent fallback to the heuristic. Wired: `POST /api/creator/projects` with `generateScript:true`, `GET /api/creator/script/status`, Creator UI checkbox. 7 mock-server tests; a mock-generated script rendered through the real pipeline (h264 1080x1920, 900 frames, 30.000 s, 0 decode errors). **NOT verified: any real Anthropic API call (no key / no paid calls made), script quality, the UI checkbox in a browser, the `ms` language output.**

## Remaining work
1. Run live ComfyUI + Zernio read-only checks on the owner machine (`scripts/windows/live-checks.ps1`, unverified). 2. Per-word caption alignment; Creator template with voice; persistent TTS install (setup script). 3. Full-scale Creator run; mid-render cancel E2E. 4. UI gaps: node collapse/groups/annotations/library, `web:dev`, run-to-selection with unrelated invalid nodes. 5. Parse/run PowerShell scripts on Windows.

## Known issues / honest limits
- Audio is a procedural ambient bed only. **No voice yet** (no TTS in this environment; M3 adapter pending). Captions are timed by word-count estimate, labelled `estimated-from-word-count` in manifest.
- Node cache key does not include code changes: bump `NodeDefinition.version` when node logic changes (stale-cache hazard seen once during development).
- Only style SF01 implemented so far; presets lacking a renderer are not offered.
- `node:sqlite` is experimental in Node 22 (warning printed).
