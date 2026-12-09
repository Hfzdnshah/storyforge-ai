import { describe, it, expect } from "vitest";
import { generateScript, normalizeScript, extractJson, llmStatus, buildPrompt } from "../src/creator/scriptgen.js";
import { compileCreatorWorkflow } from "../src/creator/template.js";
import { validateWorkflow } from "../src/runtime/index.js"; import "../src/nodes/index.js";

const brief = { title: "The Last Lantern", idea: "A courier finds a lantern that glows only for truth.", language: "en" as const, durationSeconds: 30 as const };
const good = (over: any = {}) => ({
  hooks: ["She found a lantern that only glows for the truth.", "h2", "h3"], selectedHook: 0,
  scenes: ["run", "discover", "dilemma", "choice", "resolve"].map((m, i) => ({ narration: `Narration number ${i + 1} goes here with some words in it.`, captionText: `Caption ${i + 1}`, visualDescription: `${m} scene` })), ...over,
});
const env = (o: any = {}) => ({ ANTHROPIC_API_KEY: "sk-test", STORYFORGE_LLM_LIVE: "1", ...o }) as NodeJS.ProcessEnv;
const mock = (replies: string[]) => { const calls: any[] = []; const f = (async (url: string, init: any) => { calls.push({ url, init, body: JSON.parse(init.body) }); const r = replies.shift(); return new Response(JSON.stringify({ content: [{ type: "text", text: r }] }), { status: 200 }); }) as unknown as typeof fetch; return { f, calls }; };

describe("script generator", () => {
  it("is gated: needs key AND live flag, and never calls the network otherwise", async () => {
    expect(llmStatus({} as any).ok).toBe(false); expect(llmStatus({ ANTHROPIC_API_KEY: "x" } as any).reason).toMatch(/LLM_LIVE/);
    const m = mock([]); await expect(generateScript(brief, { env: { ANTHROPIC_API_KEY: "x" } as any, fetchImpl: m.f })).rejects.toThrow(/unavailable/); expect(m.calls.length).toBe(0);
  });
  it("produces a valid 5-scene script with exact frame budget and forced motif arc", async () => {
    const m = mock(["```json\n" + JSON.stringify(good()) + "\n```"]);
    const s = await generateScript(brief, { env: env(), fetchImpl: m.f });
    expect(s.scenes.map(x => x.motif)).toEqual(["run", "discover", "dilemma", "choice", "resolve"]);
    expect(s.totalFrames).toBe(900); expect(s.scenes.reduce((a, x) => a + x.targetFrames, 0)).toBe(900); expect(s.scenes.every(x => x.targetFrames >= 30)).toBe(true);
    expect(m.calls[0].init.headers["x-api-key"]).toBe("sk-test"); expect(m.calls[0].url).toBe("https://api.anthropic.com/v1/messages");
  });
  it("retries once with the validation error, then succeeds", async () => {
    const m = mock([JSON.stringify(good({ scenes: good().scenes.slice(0, 3) })), JSON.stringify(good())]);
    const s = await generateScript(brief, { env: env(), fetchImpl: m.f }); expect(s.scenes.length).toBe(5); expect(m.calls.length).toBe(2);
    expect(JSON.stringify(m.calls[1].body.messages)).toMatch(/exactly 5 scenes/);
  });
  it("fails loudly (no silent fallback) after a second bad reply; HTTP errors do not leak the body", async () => {
    await expect(generateScript(brief, { env: env(), fetchImpl: mock(["nope", "still nope"]).f })).rejects.toThrow(/JSON/);
    const f = (async () => new Response("secret-body sk-leak", { status: 401 })) as unknown as typeof fetch;
    await expect(generateScript(brief, { env: env(), fetchImpl: f })).rejects.toThrow(/HTTP 401$/);
  });
  it("rejects over-long captions and empty narration", () => {
    expect(() => normalizeScript(good({ scenes: good().scenes.map((s: any, i: number) => (i === 1 ? { ...s, captionText: "x".repeat(200) } : s)) }), brief)).toThrow(/captionText/);
    expect(() => normalizeScript(good({ scenes: good().scenes.map((s: any, i: number) => (i === 0 ? { ...s, narration: " " } : s)) }), brief)).toThrow(/narration/);
  });
  it("extractJson tolerates fences/prose; prompt fences the idea as data", () => {
    expect((extractJson('Here:\n```json\n{"a":1}\n```') as any).a).toBe(1); expect(() => extractJson("no json")).toThrow();
    expect(buildPrompt(brief).user).toMatch(/<idea>[\s\S]*<\/idea>/);
  });
  it("generated script compiles into a valid Creator workflow marked claude-json", async () => {
    const s = await generateScript(brief, { env: env(), fetchImpl: mock([JSON.stringify(good())]).f });
    const wf = compileCreatorWorkflow({ ...brief, styleId: "SF01", script: s }); expect(wf.meta.scriptSource).toBe("claude-json"); expect(wf.meta.heuristic).toBe(false);
    expect(validateWorkflow(wf as any).ok).toBe(true);
  });
});
