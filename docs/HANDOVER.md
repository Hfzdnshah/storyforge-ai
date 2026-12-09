# StoryForge V2 — Handover (2026-12-09)

Branch `claude/nice-gates-0w35fp` (no PR opened). Last commit: Zernio v2 adapter.

## Run
`npm install && npm --prefix web install && npm run web:build && npm run api` → http://127.0.0.1:4317 (routes `/`, `/creator`, `/studio`, `/engines`).
Checks: `npm run typecheck`, `npm test`, `npm run e2e` (all green at handover: 202 unit, 15 e2e steps).

## Done
1. **Creator Studio UI** — scene editor (edit words, trim, reorder, regenerate/variant, delete, audio), undo, autosave; `src/creator/edit.ts`, `web/src/Editor.tsx`, `POST /api/creator/projects/:id/scenes`. Stale approvals rejected server-side by graph hash.
2. **Local engines (free)** — ComfyUI (loopback-only, paid/custom nodes blocked) scene stills + Ollama script generation; `src/comfy/`, `src/providers/`, `web/src/Engines.tsx`, `docs/ENGINES.md`.
3. **Publishing** — Zernio v2 default (`src/publishing/zernio2.ts`, factory `createZernioProvider`); v1 via `ZERNIO_API_VERSION=v1` (Zernio retires v1 2027-03-07). Spec: `docs/spec/PUBLISHING.md`.

4. **Series + batch queue** (`src/series/`, `web/src/Series.tsx`, route `/series`) — series bible (premise, tone, characters, rules, look, language, length, voice, hashtags, CTA) shared by every episode; batch add up to 20 episodes (Ollama scripts: max 5) as normal creator projects; per-episode metadata (caption, hashtags, notes); queue start/cancel runs episodes one at a time and STOPS at each approval gate (never approves, exports or posts). Bible edits apply to new episodes only. API: `/api/series[/:id[/episodes[/:eid]|/queue/start|/queue/cancel]]`.
5. **Platform fit** (`src/publishing/fit.ts`, `GET /api/creator/projects/:id/platform-fit`, Inspector panel) — per-platform pass/check/blocked against the published limits (duration, size, 9:16, caption, hashtags); estimate from the plan until the final render exists; uses the episode caption/hashtags for series projects. Read-only: it never changes or posts anything.
6. **Publish defaults** — `GET /api/creator/projects/:id/publish-defaults`: a series episode's caption/hashtags/title prefill the Publish panel (still dry-run only in the UI; live posting rules unchanged).
7. **Custom style variants + reference analyzer** (`src/renderer/variants.ts`, `reference.ts`, `web/src/Styles.tsx`, route `/styles`) — variants of a built-in style stored in `<data>/styles/<BASE>-vN.json`; ONLY knobs the renderers honour are offered (caption plate/text colours, position, max lines, side/bottom margins, font size, weight 400/600/700, scene fade) because scene artwork colours are hardcoded in each renderer; contrast < 3:1 is refused, < 4.5:1 warns; live PNG preview; an in-use variant cannot be deleted. Reference analyzer (`POST /api/styles/analyze-reference`, raw body, temp file deleted) reads dominant colours, brightness, chroma and cut rate and SUGGESTS a built-in style + caption colours + fade (heuristic, labelled as such); nothing from the reference is stored or copied.
8. **Recorded voice import, voice-over, overrun warning, per-scene retry** (see git log).

## Safety rules (do not weaken)
Dry-run default. Live = `STORYFORGE_PUBLISH_LIVE=1` + `--live` + owner consent bound to export/metadata/account/platform/visibility/schedule. Token only from env `ZERNIO_API_KEY`, redacted, never in frontend. Ambiguous outcomes reconcile, never resend. No paid/mandatory APIs.

## Live-verified 2026-12-09 (Zernio v2, real TikTok account; read-only + one TikTok inbox draft)
- `GET /v2/operations` = live API catalogue; `POST /v2/posts/validations` = free dry-run validator that names unknown fields. Use them before any live write.
- Accounts: `{data, pagination}`; fields `id,platform,username,displayName,status("connected"),platformStatus("active")`. No isActive/canPost/needsReconnect/issues (parser derives health, tolerant).
- Media: `POST /media/uploads` and `POST /media/uploads/{id}/complete` both REQUIRE `Idempotency-Key`. (`/completion` is wrong.)
- Post body: `platforms[].platformOptions` camelCase (`privacyLevel, allowComment, allowDuet, allowStitch, contentPreviewConfirmed, expressConsentGiven, videoMadeWithAi, draft, commercialContentType`). No `tiktokSettings`/`platformSpecificData`. `scheduledFor` UTC; top-level `isDraft` is Zernio's own, not a TikTok draft.
- TikTok BUSINESS accounts cannot post private videos via API (public only). Test delivery = `platformOptions.draft:true` + `publishNow:true` -> lands in the TikTok MOBILE APP inbox (post id `v_inbox_url~...`), NOT TikTok Studio web Drafts. Confirmed by owner.
- Zernio reports such a post as `published`/`public`; the adapter maps it to `published` (cosmetic gap: no draft_delivered signal in v2).

## Still unverified
- ComfyUI and Ollama never run against real servers (only fake-server tests).
- YouTube/Instagram live posting (no such accounts connected); Instagram drafts are refused by design.
Submit an approved job with `storyforge publishing run --job ID` (dry-run unless live; `--retry [--confirm-not-posted]` after a failure).
Live runs need a key (env `ZERNIO_API_KEY`), `STORYFORGE_PUBLISH_LIVE=1`, `--live`, owner consent; after a failed create, `retry` demands proof no remote post exists (list posts) before `confirmNotPostedRemotely`.

## Deferred / blocked
- Needs owner decision: opt-in cloud LLM/TTS providers (spec wants spend caps; conflicts with the no-paid-API rule), AI Command Office adapter (needs the real endpoint docs; no assumed endpoints).
- Cannot be verified here: Windows packaging/PowerShell scripts, real ComfyUI/Ollama/Piper runs (only fake servers; espeak-ng verified for real).
- Not built: per-word caption timing (needs a local aligner such as whisper, user-installed), more built-in styles/renderers, scene-artwork colour variants (needs renderer theming), asset library, analytics/autopilot, Node Studio Pro (groups, scene map, node packs), DB migration runner.

## Next recommended
One real end-to-end run of each integration before adding features.

## Schema migrations (done)
- `src/runtime/migrations.ts`: versioned, checksummed, transactional (`BEGIN IMMEDIATE`) migrations tracked in `schema_migration`. `RunStore`/`PublishingStore` call `migrateDb` on open.
- Rules: **append only**; never edit an applied migration (checksum mismatch is refused); a DB newer than the app is refused.
- An existing DB gets a safety copy (`VACUUM INTO <data>/backups/storyforge-before-vN-<ts>.db`) before the first pending migration.
- CLI: `db status` (read-only, exit 1 if newer/changed) and `db migrate`. `/api/health` returns `schema: {current, latest}`.
