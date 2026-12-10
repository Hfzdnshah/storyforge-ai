# StoryForge AI

StoryForge AI is a local-first video studio for short vertical stories (9:16, 1080x1920) aimed at TikTok, Instagram Reels and YouTube Shorts. It runs a typed graph of nodes (script, scenes, render, captions, QA, export) on your own machine, renders real H.264/AAC MP4 files with FFmpeg, and writes subtitles, a cover PNG, a contact sheet, a QA report and a JSON manifest next to each export.

It has three layers that share one engine:

- **Creator mode**: a brief compiles to a standard workflow with approval gates.
- **Node Studio**: a graph you can run from the CLI (a visual editor is planned, not built).
- **Publishing**: a provider-neutral pipeline (Zernio HTTP adapter plus a mock provider). It is dry-run by default and has never posted anything live.

Status and evidence for each milestone are in `PROGRESS.md`. Read its "Known issues / honest limits" section before relying on anything here.

## Requirements

| Requirement | Notes |
| --- | --- |
| Node.js 22 or newer | Tested on 22.23. `node:sqlite` is used and prints an experimental warning on Node 22. |
| npm | Ships with Node. Use `npm ci` so the committed `package-lock.json` is used. |
| FFmpeg and ffprobe on `PATH` | Must include the `libx264` encoder and the native `aac` encoder. Check with `ffmpeg -hide_banner -encoders`. Tested with FFmpeg 6.1.1. |
| Free disk space | Renders and caches are written under `data/` (gitignored). The doctor reports free space; check it before long runs. |
| Windows: PowerShell 5.1 or PowerShell 7 | Only needed for the scripts in `scripts/windows/`. See the Windows section for their status. |
| Optional: local ComfyUI | Expected at `http://127.0.0.1:8188` (override with `COMFY_URL`). Not verified against a real server; see limits. |
| Optional: Zernio account and API key | Only for account listing and the read-only live checks. Not needed for rendering. |

## Quick start

From the repository root:

```bash
npm ci
npm run typecheck
npm test
npm run sf -- doctor
npm run sf -- workflow run --file tests/fixtures/m1-render.workflow.json
```

The last command renders the 30-second demo "The Last Lantern" (1080x1920) into `data/exports/last-lantern-m1/`. Outputs include the MP4, SRT, cover PNG, contact sheet, QA JSON and manifest. Re-running it hits the cache and is much faster.

On Windows, the equivalent steps are in `scripts/windows/` (see below).

## CLI commands

All commands are run as `npm run sf -- <command>`. The `sf` script is `tsx src/cli/index.ts` (see `package.json`). Output is JSON.

Environment and inspection:

- `doctor`: reports Node version, FFmpeg/ffprobe presence, `libx264` and `aac` support, free disk, the list of style IDs, ComfyUI reachability (`GET /system_stats`) and whether `ZERNIO_API_KEY` is set (boolean only).
- `styles list`: lists available style presets.
- `nodes list`: lists registered node types and whether each is available.

Workflows (graph runtime):

- `workflow validate --file F`: validates a workflow JSON file (cycles, types, missing inputs).
- `workflow run --file F [--target N] [--approvals F.json] [--require-approvals] [--no-cache] [--data DIR]`: runs a workflow. `--data` defaults to `STORYFORGE_DATA` or `data`.
- `workflow status --run ID`: shows a run and its node states.
- `workflow list`: lists stored workflows.
- `workflow import --file F`: stores a workflow (revision-tracked).
- `workflow export --workflow ID [--revision N] [--file F]`: exports a stored workflow.
- `workflow cancel --run ID`: cancels a run on the running API.
- `workflow approve --run ID --node N --hash H [--decision approve|reject] [--actor A]`: records an approval on the running API. The hash is bound to the artifact being approved.

`workflow cancel` and `workflow approve` need the API running (`npm run api`), and read its address from `--api` or `STORYFORGE_API` (default `http://127.0.0.1:4317`).

Creator mode:

- `creator new --brief F.json`: creates a creator project from a brief JSON file (`brief` and optional `options` keys). With no model-generated script the heuristic offline script is used and marked as such in the metadata.

Publishing (dry-run unless both live gates are set; see Safety defaults):

- `publishing accounts [--show-ids]`: lists connected accounts. This makes a read-only `GET` to Zernio using `ZERNIO_API_KEY`.
- `publishing draft --export NAME --account ID [--title T] [--summary S] [--hashtags a,b] [--visibility private] [--at ISO8601] [--tz Zone] [--project ID]`: creates a draft from `data/exports/NAME/NAME-manifest.json`. Account can be a full ID or a unique suffix.
- `publishing approve --job ID`: records owner consent bound to the export and metadata hashes.
- `publishing schedule --job ID --at ISO8601 [--tz Zone]`: sets the schedule and submits the job.
- `publishing status --job ID [--poll]`: shows job state and audit log; `--poll` asks the provider.
- `publishing pause --rule ID`: disables a schedule rule and cancels remote posts where possible.
- `publishing reconcile --job ID`: reconciles a job with the provider.

Server:

- `npm run api`: starts the local Fastify API on `127.0.0.1:4317` (loopback only). Port and data root: `STORYFORGE_PORT`, `STORYFORGE_DATA`.
- `npm test`: runs the Vitest suite. Live tests are skipped unless their opt-in variables are set.
- `npm run typecheck`: runs `tsc --noEmit`.

## Environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `STORYFORGE_DATA` | Data root for runs, exports and the SQLite store | `data` |
| `STORYFORGE_PORT` | API port (loopback only) | `4317` |
| `STORYFORGE_API` | Address the CLI uses to reach the running API | `http://127.0.0.1:4317` |
| `COMFY_URL` | ComfyUI base URL | `http://127.0.0.1:8188` |
| `COMFY_ALLOW_HOSTS` | Comma-separated extra hosts ComfyUI may use (owner allowlist) | empty (loopback only) |
| `ZERNIO_API_KEY` | Zernio bearer token. Read only from the environment; never stored in files | unset |
| `ZERNIO_BASE_URL` | Zernio API base | `https://api.zernio.com/v2` |
| `STORYFORGE_PUBLISH_LIVE` | Must be `1`, together with `--live` on a publishing command, to allow external writes | unset |
| `STORYFORGE_COMFY_LIVE` | `1` enables the live ComfyUI read-only test | unset |
| `STORYFORGE_ZERNIO_LIVE` | `1` enables the live Zernio read-only test | unset |

There is no `.env` loader. Set variables in the shell for the session. `.env*` files are gitignored, but none are read.

## Safety defaults

- **Publishing is dry-run by default.** An external write needs all of: `STORYFORGE_PUBLISH_LIVE=1`, the `--live` flag, and a valid owner consent recorded with `publishing approve` that matches the export and metadata hashes. Without these, the publishing commands produce previews only.
- **No live post, upload or cancel has been made on any platform**, per `PROGRESS.md`. The only live call recorded there is a read-only account listing, and its result on the owner's account is not verified from this repository.
- **Secrets stay in the environment.** The Zernio token is taken from `ZERNIO_API_KEY` and is redacted from error messages. Do not put tokens in workflow JSON, briefs, manifests or commit them.
- **ComfyUI is loopback-only by default.** Non-loopback hosts need `COMFY_ALLOW_HOSTS` or an owner allowlist. StoryForge never sends `/interrupt`, never frees or clears a shared server, and only deletes prompts it owns.
- **The API binds to `127.0.0.1` only.** It is not meant to be exposed on a network.
- **Live checks are opt-in.** Tests and scripts that touch external services are skipped unless their `STORYFORGE_*_LIVE=1` flag is set, and the live checks are read-only `GET` requests.
- **Approvals are bound to content.** Approval nodes record the artifact hash, so an approval for one render cannot be applied to a different one.

## Windows

Scripts are in `scripts/windows/`. Run them from PowerShell in the repository root. If script execution is blocked, use a per-process bypass:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\windows\setup.ps1
```

| Script | What it does |
| --- | --- |
| `setup.ps1` | Checks Node 22+, FFmpeg with `libx264` and `aac`, and ffprobe. Then runs `npm ci` and `npm run sf -- doctor`. It does not install Node or FFmpeg. |
| `doctor.ps1` | Runs `npm run sf -- doctor` and returns its exit code. |
| `run-api.ps1` | Starts the local API on `127.0.0.1`. Optional `-Port` and `-DataDir` parameters. |
| `live-checks.ps1` | Read-only checks: ComfyUI `GET /system_stats` and Zernio `GET /accounts`. Each runs only when its opt-in variable is set. Tokens come from environment variables and are never printed. |

For the Zernio check, set the token in the same PowerShell session only, for example `$env:ZERNIO_API_KEY = "<your key>"`, and close the window afterwards. Do not save it in a script, profile or file.

**Status: the Windows scripts have not been run.** They were written without access to a Windows machine or PowerShell in the build environment. Treat them as unverified until someone runs them on Windows and records the output in `PROGRESS.md`.

## Architecture (short)

- `src/schema`: shared types and zod schemas.
- `src/runtime`: graph validation, topological scheduling, bounded concurrency, content-hash node cache, SQLite run store (`node:sqlite`), cancellation, restart recovery, approvals.
- `src/nodes`: node definitions registered through `registerNode`. Node logic changes must bump the node `version`, because the cache key does not include code.
- `src/renderer`: style presets and FFmpeg-based rendering.
- `src/comfy`: ComfyUI bridge (client, validator, owned-only cancel, a CPU image-sequence node).
- `src/creator`: creator template and brief handling.
- `src/publishing`: provider interface, Zernio adapter, mock provider, consent, idempotency, calendar, metadata, CLI.
- `src/api`: Fastify server and service layer.
- `src/cli`: the `sf` command.
- `docs/spec`: product and engineering specs. `PROGRESS.md`: verified milestones and evidence.

## Known limits (honest)

- **No web UI yet.** The visual Node Studio and Creator UI are not built. `npm run api` serves the API only; `apps/web/dist` does not exist.
- **ComfyUI is not verified against a real server.** The bridge is tested against a mock server. The live check is written but has not been run against a live ComfyUI in this environment.
- **No voice.** Audio is a procedural ambient bed. No TTS adapter is installed or implemented yet.
- **Captions are timed by word-count estimate**, not forced alignment. The manifest labels them `estimated-from-word-count`.
- **Styles:** check `npm run sf -- styles list` against `PROGRESS.md`. Presets without a renderer are not offered. Full-length renders of the later styles and their visual quality have not been reviewed end to end.
- **Publishing:** the Zernio adapter uses the v1 API, which Zernio has marked as deprecated (support ends 2027-03-07). The v2 migration is not done. Scheduling and posting paths are tested against mocks only.
- **`node:sqlite`** is experimental on Node 22 and prints a warning.
- **Windows** setup and scripts are unverified (see above).
- The build and test evidence in `PROGRESS.md` comes from a Linux container, not from the owner's Windows machine.
