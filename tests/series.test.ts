import { describe, it, expect, beforeEach, afterEach } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createServer, type StudioServer } from "../src/api/server.js";
import { SeriesBible, bibleContext, characterPrompt, composeEpisodeBrief } from "../src/series/series.js";

let root: string, S: StudioServer;
beforeEach(async () => { root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-series-")); S = await createServer({ dataRoot: root, projectRoot: process.cwd() }); });
afterEach(async () => { await S.close(); });
const call = async (method: string, url: string, payload?: any) => { const r = await S.app.inject({ method: method as any, url, payload }); return { status: r.statusCode, body: r.json() as any }; };
const bible = { premise: "A courier and a talking lantern deliver truth to a village.", tone: "warm, quiet", language: "en", styleId: "SF01", durationSeconds: 15, characters: [{ name: "Mira", look: "young courier, red scarf, brown satchel" }], rules: ["no violence"], hashtags: ["lantern", "#story"], callToAction: "Follow for the next one." };
const waitFor = async (fn: () => Promise<boolean>, ms = 60000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); } throw new Error("timeout"); };

describe("series bible", () => {
  it("validates strictly, normalises hashtags and caps lists", () => {
    const b = SeriesBible.parse(bible); expect(b.hashtags).toEqual(["#lantern", "#story"]);
    expect(() => SeriesBible.parse({ ...bible, hashtags: ["bad tag!"] })).toThrow(); expect(() => SeriesBible.parse({ ...bible, extra: 1 })).toThrow(); expect(() => SeriesBible.parse({ ...bible, characters: Array(9).fill({ name: "a", look: "b" }) })).toThrow();
    expect(() => SeriesBible.parse({ ...bible, durationSeconds: 20 })).toThrow();
  });
  it("turns the bible into LLM context, a stable character prompt and an episode brief", () => {
    const b = SeriesBible.parse(bible); expect(bibleContext(b)).toMatch(/Mira: young courier/); expect(bibleContext(b)).toMatch(/Rules: no violence/); expect(characterPrompt(b)).toBe("Mira: young courier, red scarf, brown satchel");
    const e = composeEpisodeBrief(SeriesBible.parse({ ...bible, voice: { engine: "espeak-ng" }, visuals: { engine: "comfyui", model: "m.safetensors" } }), { title: "T", idea: "I" });
    expect(e).toMatchObject({ language: "en", durationSeconds: 15, styleId: "SF01", voice: { engine: "espeak-ng" }, visuals: { engine: "comfyui", model: "m.safetensors", characterPrompt: "Mira: young courier, red scarf, brown satchel" } });
  });
});

describe("series API + batch queue", () => {
  it("creates a series, adds episodes in a batch (per-item results), keeps numbering and inherits the bible", async () => {
    expect((await call("POST", "/api/series", { name: "Lantern", bible: { ...bible, durationSeconds: 20 } })).status).toBe(422);
    const s = await call("POST", "/api/series", { name: "Lantern", bible }); expect(s.status).toBe(201); const id = s.body.id;
    const r = await call("POST", `/api/series/${id}/episodes`, { episodes: [{ title: "Ep one", idea: "The lantern glows." }, { title: "Bad", idea: "x", script: { nope: true } }, { title: "Ep two", idea: "The village asks." }] });
    expect(r.status).toBe(201); expect(r.body.results.map((x: any) => x.ok)).toEqual([true, false, true]); expect(r.body.results[1].error).toMatch(/script|invalid/i);
    const g = (await call("GET", `/api/series/${id}`)).body; expect(g.episodes.map((e: any) => e.number)).toEqual([1, 2]); expect(g.episodes[0].metadata.hashtags).toEqual(["#lantern", "#story"]); expect(g.episodes[0].metadata.description).toBe("Follow for the next one.");
    const proj = (await call("GET", `/api/creator/projects/${g.episodes[0].projectId}`)).body; expect(proj.workflow.meta).toMatchObject({ language: "en", durationSeconds: 15, styleId: "SF01", title: "Ep one" });
    expect((await call("POST", `/api/series/${id}/episodes`, { episodes: Array.from({ length: 21 }, (_, i) => ({ title: `E${i}`, idea: "x" })) })).status).toBe(422);
    const ol = await call("POST", `/api/series/${id}/episodes`, { episodes: [{ title: "Q", idea: "x" }], scriptEngine: "ollama" }); expect(ol.status).toBe(422); expect(ol.body.results[0].error).toMatch(/script engine/); // no model configured: explicit, no episode created
    expect((await call("POST", `/api/series/${id}/episodes`, { episodes: Array.from({ length: 6 }, (_, i) => ({ title: `E${i}`, idea: "x" })), scriptEngine: "ollama" })).status).toBe(422);
    const ep = g.episodes[0]; const pa = await call("PATCH", `/api/series/${id}/episodes/${ep.id}`, { metadata: { description: "Ep 1 caption", hashtags: ["one"], notes: "post Friday" } }); expect(pa.status).toBe(200); expect(pa.body.metadata).toMatchObject({ description: "Ep 1 caption", hashtags: ["#one"] });
    expect((await call("PATCH", `/api/series/${id}/episodes/${ep.id}`, { metadata: { hashtags: ["bad tag"] } })).status).toBe(422); expect((await call("GET", "/api/series/nope")).status).toBe(404);
    const b2 = await call("PUT", `/api/series/${id}`, { bible: { ...bible, premise: "New premise." } }); expect(b2.body.bible.premise).toBe("New premise."); expect((await call("GET", `/api/series/${id}`)).body.episodes).toHaveLength(2); // existing episodes untouched
  });
  it("queue/start runs every episode to its first approval gate, never past it, and skips ones already waiting", async () => {
    const id = (await call("POST", "/api/series", { name: "Q", bible })).body.id;
    await call("POST", `/api/series/${id}/episodes`, { episodes: [{ title: "A", idea: "one" }, { title: "B", idea: "two" }, { title: "C", idea: "three" }] });
    const st = await call("POST", `/api/series/${id}/queue/start`, {}); expect(st.body.started).toHaveLength(3); expect(st.body.skipped).toEqual([]);
    await waitFor(async () => (await call("GET", `/api/series/${id}`)).body.episodes.every((e: any) => e.run?.status === "waiting_approval"));
    const eps = (await call("GET", `/api/series/${id}`)).body.episodes; expect(eps.map((e: any) => e.run.waitingFor)).toEqual(["approve_script", "approve_script", "approve_script"]);
    const again = await call("POST", `/api/series/${id}/queue/start`, {}); expect(again.body.started).toEqual([]); expect(again.body.skipped.map((x: any) => x.reason)).toEqual(["waiting_approval", "waiting_approval", "waiting_approval"]);
    const only = await call("POST", `/api/series/${id}/queue/start`, { episodeIds: [eps[1].id] }); expect(only.body.started).toEqual([]);
    expect((await call("POST", `/api/series/${id}/queue/cancel`, {})).body.cancelled).toEqual([]); // waiting-for-review runs are not running
  }, 120000);
});

describe("publish defaults", () => {
  it("fills title, caption and hashtags from the series episode; falls back to the project's own brief", async () => {
    const id = (await call("POST", "/api/series", { name: "Lantern", bible })).body.id; const r = (await call("POST", `/api/series/${id}/episodes`, { episodes: [{ title: "Ep one", idea: "The lantern glows." }] })).body.results[0].episode;
    await call("PATCH", `/api/series/${id}/episodes/${r.id}`, { metadata: { description: "Mira finds a glowing lantern.", hashtags: ["lantern", "truth"], notes: "" } });
    const d = (await call("GET", `/api/creator/projects/${r.projectId}/publish-defaults`)).body; expect(d).toMatchObject({ source: "series", series: "Lantern", episode: 1, title: "Ep one", summary: "Mira finds a glowing lantern.", hashtags: ["#lantern", "#truth"], language: "en" });
    const solo = (await call("POST", "/api/creator/projects", { brief: { title: "Solo", idea: "A solo idea.", durationSeconds: 15, styleId: "SF01" } })).body;
    expect((await call("GET", `/api/creator/projects/${solo.projectId}/publish-defaults`)).body).toMatchObject({ source: "project", title: "Solo", summary: "A solo idea.", hashtags: [] });
    expect((await call("GET", "/api/creator/projects/nope/publish-defaults")).status).toBe(404);
  });
});
