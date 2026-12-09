# StoryForge AI — product and technical specification
## 1. Research and boundaries
Public reference pages inspected 9 Dec 2026:
- https://creagoai.com/index.html#how — prompt-driven, local execution, style selection and review.
- https://creagoai.com/library.html — searchable catalog of 64 styles across eight categories as listed on the retrieved page, previews and copyable requests.
- https://creagoai.com/process.html — staged production with human review of script, appearance, opening preview and final output.
These describe advertised behavior, not verified internal implementation. We propose an independent application, not a clone. No existing paid library assets, names/IDs, video examples or popularity metrics may be reused. No guarantees of views or revenue. No stream clipping in MVP; optional later only for authorized content.

## 2. Product experience
Local web workspace, desktop-first, responsive secondary. Original visual direction: charcoal blue, warm amber highlights, cool mint success states, spacious editorial layout, readable sans-serif text. Sidebar: Overview, Projects, New Video, Styles, Assets, Render Queue, Settings. Main project view: production checklist left, large 9:16 stage center, editable properties right. Distinct interface rather than mimicking reference site.
- Dashboard: resume projects, real job status, recent exports, disk usage, dependency health.
- New Video wizard: idea, audience, language (English, Malay), platform, aspect (9:16 default, 16:9 and 1:1 optional), duration (15/30/60 seconds), tone, inputs, narration mode, budget (zero paid default).
- Three entry routes: choose preset, derive visual characteristics from an owned reference file, or create three original style candidates from description.
- Style catalog: categories Story, Education, Characters, Motion Art, Product, Data, Typography, 3D-like. Search/tags/favorites; cards show actual rendered thumbnail/5s preview, name, recommended use, complexity, local compute estimate (measured or clearly labeled), version, license, use style, copy CLI request. No invented viral view counts.
- Script review: three novel hooks, narration, scene table (time, visuals, audio, caption), edit, regenerate selected scene, approve.
- Art review: first/complex/quiet scene stills with palette, type, reference notes. Regenerate or edit individual boards. Require approval.
- Preview: real 5–10s opening with actual voice/audio, playable locally. Review/reject/approve.
- Render monitor: stage and scene progress measured from renderer, logs, retry/cancel, error explanations.
- Final review: playback, inspect QA, approve release, export MP4/SRT/PNG/metadata. Never auto-post by default.
- Settings: render settings, language voices, dependency checks, local model and optional provider configuration, budget caps and data storage.

## 3. Architecture (proposed, verify current dependency compatibility)
Use TypeScript + React/Vite UI, Fastify local backend, SQLite persistent store, Remotion or an equivalent deterministic React/SVG animation engine, FFmpeg/ffprobe for muxing and validation. Choose native Node-supported SQLite driver after checking environment. Use a single Node worker initially with persistent queue and bounded concurrency=1. Python optional only for model adapters, OpenCV reference analysis or audio tools. Avoid Redis, Docker, cloud DB and GPU requirements for MVP. Provide Windows PowerShell setup/run scripts and cross-platform npm scripts. Bind localhost only, no remote exposure. Test supported Node runtime and pin dependencies/lockfile. Document license requirements before commercial distribution, especially renderer and codecs; if unsuitable, prefer open-source SVG/Canvas frame renderer + FFmpeg.
Components:
- UI -> local API -> orchestrator -> persistent stage/job store -> bounded worker
- Worker -> script/style/voice/image adapters -> scene renderer -> FFmpeg -> QA -> export
- Claude Code integration -> CLI invokes identical backend functions, no duplicate state machine.
- ComfyUI installed separately by owner: optional adapter with user-provided localhost address, workflow JSON and model checkpoint mapping. Probe connectivity, submit approved workflow, poll status, download authorized outputs, handle cancellation/timeouts and record parameters/seed. No automatic model downloads. For unavailable GPU use vector animation/still motion.

## 4. Real production protocol
1. Preflight checks: binaries, disk, writable directories, renderer, voice and provider capabilities.
2. Normalize brief, infer only safe defaults; flag ambiguities.
3. Resolve or create versioned StyleSpec. Reference analysis (later) samples frames locally and estimates palette, cut intervals, composition and text density, then creates original design rules. Never lift logos, narration, distinctive characters or sound. Require ownership/permission.
4. Generate structured script and 3 candidate hooks; validate duration and original content; approve script revision.
5. Produce three original stills; approve visual revision.
6. Freeze scene specifications and assets; synthesize/import narration line by line. Real durations determined by ffprobe; retime scene ranges and word or segment captions (label accuracy). If narration exceeds target, request text/duration change instead of excessive speedup.
7. Render first 5–10s with synchronized captions and mix; approve preview.
8. Render sequentially or with bounded concurrency. Resume cached scenes by content hash. Each scene has start/end frames and asset hashes.
9. Mix original/authorized music and SFX underneath voice; normalize loudness, avoid clipping, produce SRT.
10. Automated QA: dimensions, duration, frame count, decode, black/frozen frame warnings (not automatic rejection for intentionally static artwork), audio clipping, caption bounds, asset existence, contact sheet. Optional local vision critic, clearly distinguish automated versus manual review.
11. Final review and approve; export verified artifact, metadata and cover. Reject returns to precise affected stage.
Approval records bind artifact hash + revision + actor + timestamp. Editing script invalidates all dependent outputs; changing style invalidates boards/preview/render, not approved script unless changed; changing music invalidates preview/mix/final; never reuse stale approval. Guided default; optional headless mode explicitly requested with preauthorized parameters still runs QA and final manual publishing review.

## 5. Data contracts
Use Zod or equivalent schemas, JSON versioning, validation before writing. All timings integer frames at fixed project fps (30 default), end exclusive. Duration tolerance <= one frame for video track after muxing (audio codec padding documented). 
Project {id, title, brief, language, platform, width, height, fps, targetSeconds, styleId, styleVersion, revision, state, createdAt, updatedAt}
StyleSpec {id, version, name, category, tags, palette, typography:{family,size,weight}, background, characterRules, composition, motion:{easing,transitionFrames,camera,tempo}, caption:{position,maxLines,safeMargins}, soundRules, rendererKey, license, thumbnailAssetId, previewAssetId}
Script {projectId,revision,hooks[],selectedHook, scenes:[{id,order,narration,visualDescription,captionText,targetFrames,sfxCue}], totalFrames}
ScenePlan {sceneId,startFrame,endFrame,rendererKey,params,assets:[assetId],voiceAssetId,captions:[{startFrame,endFrame,text}],seed}
Asset {id,projectId,type,path,sha256,origin,license,provider,metadata}
Job {id,projectId,stage,revision,status,attempt,progress,errorCode,errorMessage,heartbeat,createdAt,updatedAt}
Approval {id,projectId,stage,revision,artifactHash,decision,note,actor,at}
Export {id,projectId,revision,mp4AssetId,srtAssetId,coverAssetId,manifestAssetId,qaStatus}
DB foreign keys, migrations, indexes for job status/project, transactional job claim. File paths relative to configured root, paths canonicalized and traversal prevented. Stages: DRAFT -> SCRIPT_REVIEW -> LOOK_REVIEW -> PREVIEW_REVIEW -> RENDER_READY -> RENDERING -> QA -> FINAL_REVIEW -> EXPORTED; FAILED/CANCELLED recover via job history. Store actual artifacts before advancing; ensure recovery after process death. Limit retry to 2 transient attempts with explicit retry for permanent failures.

## 6. API + CLI contract
All routes local, JSON validated; errors {code,message,details?}; status 409 invalid transition/stale revision; 422 validation; 404 missing; 503 provider unavailable.
GET /api/health, /api/styles, /api/styles/:id, /api/projects, /api/projects/:id, /api/projects/:id/jobs, /api/jobs/:id, /api/projects/:id/artifacts
POST /api/projects (brief), /api/projects/:id/script/generate, /api/projects/:id/boards/generate, /api/projects/:id/preview, /api/projects/:id/render, /api/projects/:id/export, /api/projects/:id/approve (stage, revision, hash, decision), /api/jobs/:id/cancel, /api/jobs/:id/retry
PATCH /api/projects/:id/script, /api/projects/:id/settings with expectedRevision.
POST /api/assets/import (multipart; file size/type checks; no arbitrary executable uploads)
GET /api/assets/:id/content (authorized local file and range support for video)
GET /api/jobs/:id/events (SSE optional; polling works fallback)
CLI: storyforge doctor | styles list | project create --brief brief.json | script generate --project ID | approve --project ID --stage script --revision N --hash HASH | boards | preview | render | status | export. Commands return structured JSON with artifact paths and errors. No shell interpolation: spawn binaries with argument arrays. Prefer CLI first; optional local MCP server later exposes list_styles/create_project/generate_script/get_status/approve_stage/render/export via narrowly scoped tools with human approval for paid operations.
Claude can produce Script JSON directly using project schemas and import through CLI; do not require duplicate API subscription.

## 7. Original template seed catalog
Implement first four as real reusable renderer modules, then expand via combinable typed components. No copied presets.
| ID | Name | Original visual system | Core mechanics |
| SF01 | Lantern Fables | warm paper textures, abstract human silhouettes | parallax, reveal, symbolic props |
| SF02 | Midnight Dossiers | slate blue, amber clues, evidence cards | pan/zoom, suspense cuts, reveal |
| SF03 | Circuit Chalk | dark chalkboard, mint diagrams | arrows, animated paths, label callouts |
| SF04 | Tiny Clay Town | geometric rounded forms, soft pastel | shape motion, layered depth, bounce |
| SF05 | Ocean Atlas | deep blue geometric marine motifs | depth layers, timeline gauges |
| SF06 | Paper Quest | cut paper, terracotta and cream | scene masks, page wipes |
| SF07 | Orbit Facts | star charts, silver and purple | orbital paths, scale comparisons |
| SF08 | Pixel Postcards | original low-resolution sprites | stepped movement, tile transitions |
| SF09 | Quiet Decisions | clean abstract characters, muted green | split choices, contrasting outcomes |
| SF10 | Numbers in Motion | editorial typography, blue accents | bars, counters, charts |
| SF11 | Founder Notes | modern brand-neutral cream layouts | cards, product labels, callouts |
| SF12 | Neon Riddle | purple shadows, teal edges | silhouette reveals, timed question |
Typography: bundled redistributable fonts with license. Use original SVG primitives and procedural textures. Provide a deterministic seed and generated preview for every installed style, not fake thumbnails. Store preset JSON separately, validated at startup. Expand to 24+ only after quality is proven. Add custom preset editor after MVP.

## 8. Cost and provider policy
Default: offline animation + procedural vectors + imported script/Claude-generated JSON + imported audio or a tested local voice + FFmpeg. No obligatory service. Offline template script fallback may be simplistic; clearly mark heuristic mode. Optional Ollama local LLM and Piper-compatible TTS where installed models and licenses permit; English/Malay support must be detected, no false promise. If Malay model missing, user imports recordings or selects permitted external service. Optional image generation via existing ComfyUI. Optional user-key cloud LLM/TTS adapters, disabled by default, with estimate, explicit spend authorization/cap and failure handling. Never label all cloud operations free; account plan and rates vary. Secrets environment variables/OS secure storage, never frontend, logs or Git. No automatic posting; Phase 4 may integrate AI Command Office using authenticated documented endpoints only, and Zernio if available and explicitly authorized.
## 9. Rendering details
Use timeline in frames as single source of truth. Reusable components CharacterRig, TextReveal, CameraPan, ProgressBar, ParticleField, SceneTransition, CaptionOverlay. Deterministic random seed. Maintain safe title margins (configurable recommended 8% sides, 12% top, 20% bottom for vertical, preview overlays not claims of official platform specs). Text wraps and respects bounds; fonts loaded locally. Render preview low-res 540x960 then final 1080x1920/30fps. H.264 yuv420p, AAC, faststart; quality preset CRF 18–23 configurable. Example FFmpeg mux via safe args, not hardcoded path: ffmpeg -i video.mp4 -i mix.wav -c:v libx264 -pix_fmt yuv420p -crf 20 -c:a aac -movflags +faststart output.mp4. Explicitly handle silent mode and track lengths. Use 2K/4K only after benchmark. Captions export SRT, optional baked captions. For music choose owner-supplied or licensed recordings; no unlicensed tracks.
## 10. Files and recovery
repo: apps/web, apps/api, packages/schema, packages/renderer, packages/adapters, packages/cli, presets, tests/fixtures, scripts, docs. User data outside Git (configurable): data/projects/<uuid>/{brief.json,script.json,style.json,boards/,voice/,scenes/,preview/,exports/,logs/}; DB and cache separate. Use atomic temporary file rename, hashes, no arbitrary file deletion. Cleanup via explicit project action. Recovery reloads persisted jobs, marks interrupted jobs, preserves good artifacts and supports resume. Logs redact keys and personal data.
## 11. Milestones and acceptance
M0: inspect machine/repo, document choices, scaffold, doctor and tests. No broad install without approval.
M1: core render vertical slice. Build SF01, script fixture -> frame timeline -> real 30s 9:16 MP4, SRT, cover; ffprobe and decode evidence. CPU-only path works.
M2: persistent API/UI project wizard, style picker (4 working originals), editable storyboards, revision-bound approvals, actual opening preview, queue recovery and export. No fake progress.
M3: script and voice adapters, user-recorded voice, optional local LLM/TTS, scene retiming, captions, per-scene retry, asset provenance and QA. Sample English; Malay if supported or recorded voice.
M4: custom style variants, reference analyzer, optional ComfyUI, expand library, reusable character continuity, batch queue, series bible and per-episode metadata. Integrate AI Command Office as opt-in project brief/status/artifact adapter; no fake endpoint assumptions.
M5: opt-in cloud providers, packaging, platform export profiles, authorized posting integration and optional authorized long-to-short clipping. No scope creep before earlier acceptance.
Tests: schema validation, frame duration math, caption overlap, state transitions, stale approvals, queue restart, cancellation, retries, file traversal, secrets redaction, missing binaries/providers, no-key/no-GPU path. Integration renders 3s fixture and 30s narrative, validates MP4 codecs/dimensions/fps, audio sync, no decoding errors, 3 preview boards, exported files. E2E create->approve->preview->render->export and reopen after restart. Document render wall time, CPU/RAM/disk, not speculative performance. Use Playwright for UI tests, unit test runner compatible with stack.
## 12. Demo content
Original story: The Last Lantern — A young courier finds a lantern that glows only when someone tells the truth. She must choose between hiding a mistake and saving her village.
30s, 9:16, SF01, English; optional Malay adaptation. Make 5 scenes: urgent hook (0–4s), discovery (4–10s), dilemma (10–17s), choice (17–24s), resolution (24–30s). Replace timing after voice measurement. Original procedural vector artwork, no external assets needed. Output MP4, SRT, cover PNG, JSON manifest, QA report, contact sheet.
## 13. Handoff deliverables
README with exact setup for Windows and other tested OS, .env.example without secrets, architecture notes, API/CLI documentation, preset schema and extension tutorial, install/update scripts, source/lockfile, test logs, actual exported demo, screenshots, known limitations, PROGRESS.md with completed evidence and next milestone. Owner should be able to reproduce first export following README. Never claim a milestone done if testing was not possible.

## 14. V2 amendment: node-native application
NODE_STUDIO.md is required, not an optional future feature. Add packages/graph-runtime, packages/node-registry and apps/web/src/node-studio. Creator wizard compiles a standard workflow; project approvals apply to both modes. One engine/store/worker, never two disconnected rendering implementations. M1 runs a graph via CLI, M2 adds visual authoring and shared execution, M3 adds real ComfyUI bridge and provider nodes. M4 extends groups, batch maps, node packs and workflow library. Existing milestone requirements remain.

## 15. Publishing amendment
PUBLISHING.md is mandatory M5 scope. Implement Zernio first, with direct adapters optional; automatic posting explicitly opt-in, permission and platform policy checked. Include calendar/account management, graph publishing nodes, persistent independent publishing jobs, real remote status, duplicate prevention and failure recovery. Final QA mandatory; default guided consent; unattended scheduling only where allowed and authorized. No live posts from development tests without owner approval.
