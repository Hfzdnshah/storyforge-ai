# StoryForge V2 — Handover (2026-12-09)

Branch `claude/nice-gates-0w35fp` (no PR opened). Last commit: Zernio v2 adapter.

## Run
`npm install && npm --prefix web install && npm run web:build && npm run api` → http://127.0.0.1:4317 (routes `/`, `/creator`, `/studio`, `/engines`).
Checks: `npm run typecheck`, `npm test`, `npm run e2e` (all green at handover: 202 unit, 15 e2e steps).

## Done
1. **Creator Studio UI** — scene editor (edit words, trim, reorder, regenerate/variant, delete, audio), undo, autosave; `src/creator/edit.ts`, `web/src/Editor.tsx`, `POST /api/creator/projects/:id/scenes`. Stale approvals rejected server-side by graph hash.
2. **Local engines (free)** — ComfyUI (loopback-only, paid/custom nodes blocked) scene stills + Ollama script generation; `src/comfy/`, `src/providers/`, `web/src/Engines.tsx`, `docs/ENGINES.md`.
3. **Publishing** — Zernio v2 default (`src/publishing/zernio2.ts`, factory `createZernioProvider`); v1 via `ZERNIO_API_VERSION=v1` (Zernio retires v1 2027-03-07). Spec: `docs/spec/PUBLISHING.md`.

## Safety rules (do not weaken)
Dry-run default. Live = `STORYFORGE_PUBLISH_LIVE=1` + `--live` + owner consent bound to export/metadata/account/platform/visibility/schedule. Token only from env `ZERNIO_API_KEY`, redacted, never in frontend. Ambiguous outcomes reconcile, never resend. No paid/mandatory APIs.

## NOT verified live (no keys/services in dev container)
- Zernio v2 guesses: media completion path `/media/uploads/{id}/completion`; `isDraft` on non-TikTok; account health fields; TikTok AI-disclosure field.
- ComfyUI and Ollama never run against real servers (only fake-server tests).
First live steps: `storyforge publishing accounts` (read-only) → one private/scheduled post → report exact errors.

## Deferred
Node Studio Pro, series/batch/analytics/autopilot/Command Office, asset library, subtitle styling, voice-over wiring, migration runner.

## Next recommended
One real end-to-end run of each integration before adding features.
