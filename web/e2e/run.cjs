// E2E: real API (temp data dir, mock publishing provider, dry-run) + built web UI + headless chromium.
// Usage: npm run e2e   (builds web first). Env: SF_E2E_SHOTS=<dir> to keep screenshots, SF_E2E_PORT.
const { spawn } = require("node:child_process"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const { chromium } = require("playwright");
const root = path.resolve(__dirname, "../.."); const port = Number(process.env.SF_E2E_PORT ?? 4327); const base = `http://127.0.0.1:${port}`;
const shots = process.env.SF_E2E_SHOTS ?? fs.mkdtempSync(path.join(os.tmpdir(), "sf-e2e-shots-")); fs.mkdirSync(shots, { recursive: true });
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-e2e-data-"));
const assert = (c, m) => { if (!c) throw new Error("ASSERT: " + m); };
const results = [];

async function startApi() {
  const child = spawn(process.execPath, [path.join(root, "node_modules/tsx/dist/cli.mjs"), path.join(root, "web/e2e/server.ts")], { cwd: root, env: { ...process.env, SF_E2E_PORT: String(port), SF_E2E_DATA: dataDir, STORYFORGE_PUBLISH_LIVE: "" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; child.stderr.on("data", d => (out += d)); 
  await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error("API did not start: " + out)), 30000); child.stdout.on("data", d => { out += d; if (String(out).includes("READY")) { clearTimeout(t); res(); } }); child.on("exit", c => rej(new Error("API exited " + c + " " + out))); });
  return child;
}

(async () => {
  assert(fs.existsSync(path.join(root, "web/dist/index.html")), "web/dist missing: run npm run web:build");
  const api = await startApi(); let browser;
  const t0 = Date.now();
  try {
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage(); const consoleErrors = [];
    page.on("console", m => { if (m.type() === "error") consoleErrors.push(m.text()); }); page.on("pageerror", e => consoleErrors.push("pageerror " + e.message));
    const shot = n => page.screenshot({ path: path.join(shots, n + ".png") });
    const step = async (name, fn) => { const s = Date.now(); try { await fn(); results.push([name, "ok", Date.now() - s]); console.log(`ok   ${name} (${Date.now() - s} ms)`); } catch (e) { results.push([name, "FAIL", Date.now() - s]); console.log(`FAIL ${name}: ${e.message}`); try { await shot("FAIL-" + name.replace(/\W+/g, "_")); } catch {} throw e; } };
    const J = async (m, u, body) => { const r = await page.request.fetch(base + u, { method: m, data: body, headers: { "content-type": "application/json" } }); let j; try { j = await r.json(); } catch {} return { status: r.status(), body: j }; };
    let projectId, workflowId, runIds = [];

    await step("shell: empty dashboard, sidebar collapse persists, log panel", async () => {
      await page.goto(base + "/"); await page.getByTestId("dashboard").waitFor();
      await page.getByText("No videos yet").waitFor(); await shot("00-dashboard-empty");
      const w0 = (await page.locator(".sidebar").boundingBox()).width; await page.getByTestId("sidebar-toggle").click();
      await page.waitForFunction(w => document.querySelector(".sidebar").getBoundingClientRect().width < w - 100, w0, { timeout: 3000 });
      await page.reload(); await page.getByTestId("dashboard").waitFor();
      assert((await page.locator(".sidebar").boundingBox()).width < 80, "collapsed state persists across reload");
      await page.getByTestId("sidebar-toggle").click(); await page.getByTestId("nav-log").click(); await page.getByTestId("diag-panel").waitFor(); await page.getByTestId("nav-log").click();
    });
    await step("engines: status page is honest; Creator offers local AI only when the engine is ready", async () => {
      await page.getByTestId("nav-engines").click(); await page.getByTestId("engines").waitFor(); await page.getByTestId("engine-ffmpeg").waitFor();
      assert((await page.getByTestId("engine-ffmpeg").getAttribute("data-state")) === "ready", "ffmpeg ready");
      for (const id of ["comfyui", "ollama", "tts"]) assert(["ready", "needs_setup", "unavailable"].includes(await page.getByTestId(`engine-${id}`).getAttribute("data-state")), id + " has a state");
      await page.getByText("100% free and local").waitFor(); await shot("00e-engines");
      const comfyState = await page.getByTestId("engine-comfyui").getAttribute("data-state"); await page.goto(base + "/creator");
      const opt = page.getByLabel("Visuals").locator('option[value="comfyui"]'); await opt.waitFor({ state: "attached" });
      await page.waitForFunction(st => document.querySelector('option[value="comfyui"]').disabled === (st !== "ready"), comfyState, { timeout: 5000 }); // follows ComfyUI state once engines load
      assert((await page.getByLabel("Visuals").inputValue()) === "procedural", "procedural is the default");
    });
    await step("creator: create low-res project", async () => {
      await page.goto(base + "/creator"); await page.getByLabel("Title").fill("Last Lantern");
      await page.getByLabel("Idea").fill("A fox finds a glowing lantern in a dark forest and must choose whether to keep it.");
      await page.getByLabel("Length").selectOption("15"); await page.getByLabel("Draft quality").check(); await shot("01-creator-form");
      await page.getByTestId("create-project").click(); await page.waitForURL(/\/creator\/proj_/); projectId = page.url().split("/").pop();
      await page.getByTestId("project").waitFor(); const cp = await J("GET", `/api/creator/projects/${projectId}`); workflowId = cp.body.workflowId;
      assert(cp.body.workflow.nodes.length === 19, "template A has 19 nodes");
      assert((await page.locator("[data-testid^=gate-]").count()) === 4, "4 gates shown");
    });

    await step("creator: run, gate 1 waits, stale + wrong-hash approvals are rejected", async () => {
      await page.getByTestId("start-run").click();
      await page.locator('[data-testid="gate-approve_script"][data-state="waiting_approval"]').waitFor({ timeout: 60000 });
      await page.getByTestId("review-card").waitFor(); assert((await page.getByTestId("review-card").getAttribute("data-gate")) === "approve_script", "script review shown");
      const cp = (await J("GET", `/api/creator/projects/${projectId}`)).body; const runId = cp.latestRun.id; runIds.push(runId);
      const bad = await J("POST", `/api/runs/${runId}/approve`, { nodeId: "approve_script", artifactHash: "0".repeat(64), decision: "approve", actor: "owner" });
      assert(bad.status === 409 && bad.body.code === "STALE_APPROVAL", "server rejects approval bound to a different artifact hash: " + JSON.stringify(bad));
      // edit the graph while a run waits: the UI must show the run is stale and refuse approvals
      const wf = cp.workflow; const p = await J("PATCH", `/api/workflows/${workflowId}`, { expectedRevision: wf.revision, name: wf.name + " (edited)" }); assert(p.status === 200, "patch ok " + JSON.stringify(p.body));
      await page.getByTestId("stale-banner").waitFor({ timeout: 10000 }); assert(await page.getByTestId("approve").isDisabled(), "approve disabled while stale"); await shot("02-stale-revision");
      await page.getByTestId("start-run").click();
      await page.getByTestId("stale-banner").waitFor({ state: "detached", timeout: 30000 });
    });

    const gates = [["approve_script", "03-gate-script"], ["approve_look", "04-gate-look"], ["approve_preview", "05-gate-preview"], ["approve_export", "06-gate-export"]];
    for (const [g, shotName] of gates) await step(`creator: approve ${g}`, async () => {
      await page.locator(`[data-testid="gate-${g}"][data-state="waiting_approval"]`).waitFor({ timeout: 180000 });
      await page.locator(`[data-testid=review-card][data-gate=${g}]`).waitFor();
      if (g === "approve_look") await page.locator("[data-testid=review-card] img").first().waitFor();
      if (g === "approve_preview" || g === "approve_export") await page.locator("[data-testid=review-card] video").first().waitFor();
      const hash = (await page.getByTestId("bound-hash").innerText()).replace("artifact ", "").trim(); assert(/^[0-9a-f]{64}$/.test(hash), "bound artifact hash shown");
      await shot(shotName); await page.getByTestId("approve").click();
      await page.locator(`[data-testid="gate-${g}"][data-state=succeeded]`).waitFor({ timeout: 60000 });
      await page.waitForFunction(([id, h]) => document.querySelector(`[data-testid="gate-${id}"]`)?.textContent.includes(h), [g, hash.slice(0, 12)], { timeout: 15000 }); // approved gate shows the hash it was bound to
    });

    await step("creator: final video plays and serves HTTP Range", async () => {
      await page.getByTestId("platform-fit").waitFor({ timeout: 15000 });
      const fit = (await J("GET", `/api/creator/projects/${projectId}/platform-fit`)).body; assert(fit.rendered === true && fit.platforms.length === 3 && fit.platforms.every(f => f.problems.length === 0), "rendered 15 s draft fits all three platforms: " + JSON.stringify(fit.platforms.map(f => f.problems)));
      assert((await page.getByTestId("fit-tiktok").getAttribute("data-status")) !== "blocked", "tiktok chip shown");
      await page.getByTestId("final-video").waitFor({ timeout: 120000 });
      await page.waitForFunction(() => { const v = document.querySelector('[data-testid=final-video] video'); return v && v.readyState >= 1; }, null, { timeout: 30000 });
      const info = await page.evaluate(async () => { const v = document.querySelector("[data-testid=final-video] video"); const r = await fetch(v.currentSrc, { headers: { Range: "bytes=0-99" } }); return { dur: v.duration, w: v.videoWidth, h: v.videoHeight, status: r.status, cr: r.headers.get("content-range"), len: (await r.arrayBuffer()).byteLength }; });
      assert(info.status === 206 && /^bytes 0-99\//.test(info.cr) && info.len === 100, "Range 206 " + JSON.stringify(info));
      assert(Math.abs(info.dur - 15) < 0.6 && info.w === 270 && info.h === 480, "video metadata " + JSON.stringify(info));
      await page.evaluate(() => { const v = document.querySelector("[data-testid=final-video] video"); v.currentTime = 7; }); await page.waitForTimeout(400);
      assert(await page.evaluate(() => document.querySelector("[data-testid=final-video] video").currentTime > 6.5), "seek works");
      console.log("     video:", JSON.stringify(info)); await page.getByTestId("final-video").scrollIntoViewIfNeeded(); await shot("07-final-video");
    });

    await step("creator: publish is dry-run only", async () => {
      const panel = page.getByTestId("publish-panel"); await panel.scrollIntoViewIfNeeded(); await panel.getByText("DRY RUN").first().waitFor();
      await panel.getByLabel(/youtube/i).check(); await panel.getByLabel("Publish title").fill("Last Lantern"); await panel.getByLabel("Publish description").fill("A fox and a lantern.");
      await panel.getByTestId("publish-dry-run").click(); await page.getByTestId("publish-status").first().waitFor({ timeout: 15000 });
      const t = await page.getByTestId("publish-status").first().innerText(); assert(/dry run/i.test(t), "dry-run status: " + t);
      const pj = await J("GET", "/api/publishing/jobs"); assert(pj.body.jobs.every(j => !j.remotePostId && !j.postUrl), "no remote post created");
      await shot("08-publish-dry-run");
    });

    await step("studio: open the same graph, run it, see cache hits and live log", async () => {
      await page.getByTestId("open-in-studio").click(); await page.waitForURL(/\/studio\/wf_/); await page.locator(".react-flow__node").first().waitFor();
      await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 19, null, { timeout: 10000 });
      await page.getByTestId("run-all").click();
      await page.waitForFunction(() => { const s = document.querySelector('[data-testid=run-status]'); return s && ["succeeded", "failed", "waiting_approval"].includes(s.getAttribute("data-status")); }, null, { timeout: 120000 });
      const st = await page.getByTestId("run-status").getAttribute("data-status"); assert(st === "succeeded", "studio re-run succeeded (approvals still valid for identical artifacts), got " + st);
      const hits = await page.locator('[data-cache=hit]').count(); assert(hits >= 8, "cache hits shown on nodes: " + hits);
      const logText = await page.getByTestId("panel-log").innerText(); assert(/cache hit/.test(logText) && /run/.test(logText), "log shows events");
      await page.getByTestId("tab-log").click(); await page.getByTestId("canvas").click({ position: { x: 5, y: 5 } }); await page.getByRole("button", { name: "Fit", exact: true }).click(); await page.waitForTimeout(300); await shot("09-studio-creator-graph-cached");
      for (let i = 0; i < 4; i++) await page.getByRole("button", { name: "Zoom In" }).click(); await page.waitForTimeout(500); await shot("09b-studio-zoomed-cache-badges");
    });

    let wid;
    await step("shell: dashboard lists the project; creator shows preview stage and inspector", async () => {
      await page.getByTestId("nav-dashboard").click(); await page.getByTestId("project-card").first().waitFor();
      assert((await page.getByTestId("project-card").count()) === 1, "one project card"); await shot("00b-dashboard-project");
      await page.getByTestId("project-card").first().click(); await page.waitForURL(/\/creator\/proj_/);
      await page.getByTestId("inspector").waitFor(); await page.getByTestId("scene-card").first().getByRole("button", { name: /Select scene 1/ }).click(); await page.getByText(/^Scene 1$/).waitFor(); await shot("00c-creator-three-panel");
    });
    await step("editor: edit words, trim, reorder, regenerate, undo, autosave, safe zones", async () => {
      const script = async () => { const cp = (await J("GET", `/api/creator/projects/${projectId}`)).body; return { cp, sc: cp.workflow.nodes.find(n => n.id === "script").params.script.scenes }; };
      const saved = () => page.waitForFunction(() => document.querySelector("[data-testid=ed-save-state]")?.getAttribute("data-state") === "saved", null, { timeout: 8000 });
      const r0 = (await script()).cp.workflow.revision; const ids0 = (await script()).sc.map(x => x.id);
      await page.getByLabel("Narration").fill("Edited by the e2e test."); await saved();
      let st = await script(); assert(st.sc[0].narration === "Edited by the e2e test.", "narration saved to the graph"); assert(st.cp.workflow.revision > r0, "edit made a new revision"); assert(st.cp.customized === false, "creator edits do not flag the graph customized");
      await page.getByTestId("stale-banner").waitFor({ timeout: 8000 });
      await page.getByTestId("scene-right").first().click(); await saved(); st = await script(); assert(st.sc[1].id === ids0[0] && st.sc[0].id === ids0[1], "reorder saved");
      await page.getByTestId("ed-undo").click(); await saved(); st = await script(); assert(st.sc.map(x => x.id).join() === ids0.join(), "undo restores order");
      await page.getByTestId("ed-redo").click(); await saved(); st = await script(); assert(st.sc[0].id === ids0[1], "redo re-applies order"); await page.getByTestId("ed-undo").click(); await saved();
      const f0 = (await script()).sc[0].targetFrames; await page.getByTestId("trim-handle").first().focus(); for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight"); await saved();
      st = await script(); assert(st.sc[0].targetFrames === f0 + 15, "trim saved " + st.sc[0].targetFrames); assert(st.sc.reduce((a, x) => a + x.targetFrames, 0) === st.cp.workflow.nodes.find(n => n.id === "script").params.script.totalFrames, "totalFrames consistent");
      await page.getByTestId("regen-scene").click(); await saved(); st = await script(); assert(st.sc[0].variant === 1, "regenerate bumps only this scene's variant"); assert(st.sc.slice(1).every(x => !x.variant), "other scenes untouched");
      await page.getByTestId("ed-safe").check(); await page.getByTestId("safe-zones").waitFor(); await shot("00d-editor-safe-zones");
      const bad = await page.request.fetch(`${base}/api/creator/projects/${projectId}/scenes`, { method: "POST", data: { expectedRevision: 1, ops: [{ op: "audio", volume: 0.5 }] }, headers: { "content-type": "application/json" } }); assert(bad.status() === 409, "stale revision rejected");
    });
    await step("studio: add, connect with type check, autosave, undo", async () => {
      const w = await J("POST", "/api/workflows", { schemaVersion: 1, id: "wf_e2e_blank", revision: 1, name: "E2E blank", nodes: [], edges: [], outputs: [] }); assert(w.status === 201, "create wf"); wid = w.body.id;
      await page.goto(`${base}/studio/${wid}`); await page.getByTestId("add-core.style_preset").waitFor();
      await page.getByTestId("add-core.style_preset").click(); await page.getByTestId("add-core.scene_timeline").click();
      await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 2);
      // spread the nodes so handles are not overlapping
      const nodes = page.locator(".react-flow__node"); const a = await nodes.nth(0).boundingBox(); await page.mouse.move(a.x + 40, a.y + 12); await page.mouse.down(); await page.mouse.move(a.x - 160, a.y + 40, { steps: 5 }); await page.mouse.up();
      const drag = async (from, to) => { const f = await page.getByTestId(from).boundingBox(), t = await page.getByTestId(to).boundingBox(); await page.mouse.move(f.x + f.width / 2, f.y + f.height / 2); await page.mouse.down(); await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2, { steps: 12 }); await page.mouse.up(); };
      // wrong type: STYLE output -> SCRIPT input must be refused
      await drag("h-style_preset_1-out-style", "h-scene_timeline_1-in-script"); await page.waitForTimeout(250);
      assert((await page.locator(".react-flow__edge").count()) === 0, "STYLE->SCRIPT refused");
      await drag("h-style_preset_1-out-style", "h-scene_timeline_1-in-style"); await page.locator(".react-flow__edge").first().waitFor();
      assert((await page.locator(".react-flow__edge").count()) === 1, "STYLE->STYLE connected");
      let saved = (await J("GET", `/api/workflows/${wid}`)).body; for (let i = 0; i < 80 && saved.edges.length < 1; i++) { await page.waitForTimeout(100); saved = (await J("GET", `/api/workflows/${wid}`)).body; } // poll: the label can still read "saved" before the debounce fires
       assert(saved.nodes.length === 2 && saved.edges.length === 1 && saved.revision > 1, "autosaved to server: " + JSON.stringify({ n: saved.nodes.length, e: saved.edges.length, r: saved.revision }));
      // edit a param in the inspector
      await page.getByTestId("node-style_preset_1").click(); await page.getByLabel("styleId").fill("SF02");
      await page.waitForFunction(() => /saved r\d+/.test(document.querySelector('[data-testid=save-state]').textContent), null, { timeout: 8000 });
      saved = (await J("GET", `/api/workflows/${wid}`)).body; assert(saved.nodes.find(n => n.id === "style_preset_1").params.styleId === "SF02", "param saved");
      // validate: required SCRIPT input is flagged on the exact node + port
      await page.getByRole("button", { name: /^Validate( \(\d+\))?$/ }).click(); await page.getByTestId("panel-issues").getByText(/scene_timeline_1\.script/).first().waitFor({ timeout: 8000 });
      await page.getByTestId("tab-issues").click(); await shot("10-studio-validate-issues");
      // undo twice (param edit, then connection)
      await page.getByTestId("canvas").click({ position: { x: 20, y: 20 } }); await page.getByRole("button", { name: "Undo" }).click(); await page.getByRole("button", { name: "Undo" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".react-flow__edge").length === 0, null, { timeout: 5000 });
      await page.getByRole("button", { name: "Redo" }).click(); await page.locator(".react-flow__edge").first().waitFor();
    });

    await step("studio: keyboard-accessible connect via inspector, run to selection, run events", async () => {
      await page.getByTestId("node-scene_timeline_1").click(); await page.getByLabel("input script").waitFor();
      assert((await page.getByLabel("input style").inputValue()) === "style_preset_1::style", "inspector shows the style wire");
      // add a Script source and wire it from the inspector (no mouse drag)
      await page.getByTestId("add-core.script_inline").click();
      await page.getByTestId("node-scene_timeline_1").click(); await page.getByLabel("input script").selectOption("script_inline_1::script");
      await page.waitForFunction(() => document.querySelectorAll(".react-flow__edge").length === 2);
      await page.getByTestId("node-style_preset_1").click(); await page.getByRole("button", { name: "Run to selection" }).click();
      await page.getByTestId("studio-error").waitFor(); assert(/not runnable/.test(await page.getByTestId("studio-error").innerText()), "invalid graph refuses to run (styleId param missing after undo)");
      await page.getByTestId("tab-issues").click(); await page.getByTestId("panel-issues").getByText(/style_preset_1: param styleId/).waitFor();
      await page.getByLabel("styleId").fill("SF01");
      // the Script (inline) node needs a real script: reuse the one from the creator project, typed into the JSON param editor
      const scriptJson = (await J("GET", `/api/workflows/${workflowId}`)).body.nodes.find(n => n.id === "script").params.script;
      await page.getByTestId("node-script_inline_1").click(); await page.getByLabel("script", { exact: true }).fill(JSON.stringify(scriptJson));
      await page.getByTestId("node-style_preset_1").click(); await page.getByRole("button", { name: "dismiss" }).click();
      await page.getByRole("button", { name: "Run to selection" }).click();
      await page.waitForFunction(() => ["succeeded", "cached"].includes(document.querySelector('[data-testid="node-style_preset_1"]')?.getAttribute("data-status")), null, { timeout: 30000 });
      await page.getByTestId("tab-log").click(); const lg = await page.getByTestId("panel-log").innerText(); assert(/style_preset_1 node (succeeded|cached)/.test(lg), "events streamed to log: " + lg.slice(0, 300));
      await shot("11-studio-small-graph-run");
    });

    await step("series: bible, batch add, queue stops at the first approval gate", async () => {
      await page.goto(base + "/series"); await page.getByLabel("Series name").fill("E2E Lanterns"); await page.getByLabel("Premise").fill("A courier and a lantern tell the truth."); await page.getByLabel("Characters").fill("Mira: young courier, red scarf");
      await page.getByLabel("Length").selectOption("15"); await page.getByTestId("bible-save").click(); await page.getByTestId("series-detail").waitFor();
      await page.getByLabel("New episodes").fill("First glow | The lantern glows in the rain\nA small lie | Mira hides a broken parcel"); await page.getByTestId("add-episodes").click();
      await page.locator('[data-testid=episode-row]').nth(1).waitFor(); await shot("11-series-episodes");
      const pubBefore = (await J("GET", "/api/publishing/jobs")).body.jobs.length; await page.getByTestId("queue-start").click();
      await page.waitForFunction(() => [...document.querySelectorAll("[data-testid=episode-row]")].length === 2 && [...document.querySelectorAll("[data-testid=episode-row]")].every(r => r.getAttribute("data-status") === "waiting_approval"), null, { timeout: 90000 });
      await shot("12-series-queue-waiting-review");
      const list = await J("GET", "/api/series"); const sid = list.body.series.find(x => x.name === "E2E Lanterns").id; const g = (await J("GET", `/api/series/${sid}`)).body;
      assert(g.episodes.every(e => e.run.waitingFor === "approve_script"), "queue never passes the first approval gate");
      const pubs = await J("GET", "/api/publishing/jobs"); assert(pubs.body.jobs.length === pubBefore, "the queue created no publishing job");
    });

    await step("styles: custom caption look with live preview, saved and offered in the picker", async () => {
      await page.goto(base + "/styles"); await page.getByTestId("style-preview").waitFor({ timeout: 15000 });
      const first = await page.getByTestId("style-preview").getAttribute("src"); await page.getByLabel("Caption position").selectOption("center"); await page.getByLabel("Font size").fill("80");
      await page.waitForFunction(old => document.querySelector("[data-testid=style-preview]")?.getAttribute("src") !== old, first, { timeout: 15000 }); await shot("13-styles-preview");
      await page.getByLabel("Caption box colour").fill("#808080"); await page.getByLabel("Caption text colour").fill("#888888"); await page.getByTestId("style-error").waitFor({ timeout: 10000 }); assert(await page.getByTestId("save-variant").isDisabled(), "unreadable caption colours cannot be saved");
      await page.getByLabel("Caption box colour").fill("#102030"); await page.getByLabel("Caption text colour").fill("#ffffff"); await page.getByLabel("Style name").fill("E2E center"); await page.waitForFunction(() => !document.querySelector("[data-testid=style-error]"), null, { timeout: 10000 });
      { // reference analyzer: a dark vertical image suggests Midnight Dossiers and fills the form
        const refPng = require("node:path").join(require("node:os").tmpdir(), `sf-e2e-ref-${process.pid}.png`); require("node:child_process").spawnSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=0x101826:s=270x480:d=1", "-frames:v", "1", refPng]);
        await page.getByLabel("Reference file").setInputFiles(refPng); await page.getByTestId("reference-result").waitFor({ timeout: 15000 }); assert((await page.getByTestId("reference-result").innerText()).includes("Midnight Dossiers"), "reference suggests a built-in style");
        await page.getByTestId("apply-suggestion").click(); await page.waitForFunction(() => document.querySelector("select[aria-label='Start from']").selectedOptions[0].textContent === "Midnight Dossiers", null, { timeout: 5000 }); require("node:fs").rmSync(refPng, { force: true });
        await page.getByLabel("Caption box colour").fill("#102030"); await page.getByLabel("Caption text colour").fill("#ffffff"); await page.getByLabel("Style name").fill("E2E center"); await page.waitForFunction(() => !document.querySelector("[data-testid=style-error]"), null, { timeout: 10000 });
      }
      await page.getByTestId("save-variant").click(); await page.getByTestId("my-styles").waitFor(); assert((await page.getByTestId("my-styles").innerText()).includes("E2E center"), "variant listed");
      const st = (await J("GET", "/api/styles")).body; assert(st.some(x => x.variantOf === "SF02" && x.name === "E2E center"), "variant offered by /api/styles");
      assert(st.find(x => x.id === "SF01").name === "Lantern Fables", "built-in unchanged");
    });

    assert(!consoleErrors.some(e => !/favicon|status of 422/.test(e)), "browser console errors: " + consoleErrors.join(" | "));

    console.log(`\nALL ${results.length} STEPS PASSED in ${((Date.now() - t0) / 1000).toFixed(1)} s. screenshots: ${shots}`);
  } catch (e) { console.error("\nE2E FAILED:", e.message, "\nscreenshots:", shots); process.exitCode = 1; }
  finally { await browser?.close(); api.kill("SIGTERM"); setTimeout(() => process.exit(process.exitCode ?? 0), 500); }
})();
