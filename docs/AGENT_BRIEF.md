# Shared brief for implementation agents (StoryForge AI V3)
Repo: /home/user/storyforge-ai (TypeScript ESM, Node 22, vitest, zod, tsx). Read first: PROGRESS.md, docs/spec/{CLAUDE,BUILD_SPEC,NODE_STUDIO,PUBLISHING}.md (only your sections), src/runtime/*.ts, src/nodes/core.ts (node pattern), src/schema/index.ts, tests/runtime.test.ts.
Rules:
- Real working code, real tests, no mock-that-claims-to-work. If something is blocked (no ComfyUI/GPU/credentials here), implement the real adapter, test it against a mock server/provider, and report precisely what is NOT verified live.
- Stay inside your assigned directories. Only edit shared files by appending: add one `import "./yourmodule.js";` line to src/nodes/index.ts; add npm scripts to package.json. Do NOT install npm packages unless your task lists them (concurrent installs corrupt node_modules). Do NOT run git commands. Do NOT touch another agent's directories.
- Never make paid requests, download models, send real social posts, or call any write/mutating Zernio MCP tool. No secrets in code, logs, JSON responses or workflow params.
- Nodes register via registerNode (src/runtime/registry.ts); bump `version` when logic changes; media is AssetRef, never base64; path safety via safeJoin.
- Verify: `npx tsc --noEmit` clean and `npx vitest run` green (run only your test files while iterating, then the full suite once).
- Final report to the orchestrator: ≤200 words: files created, commands to run, test counts, evidence, and an explicit "NOT verified" list. No prose recap.
