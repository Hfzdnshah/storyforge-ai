import { describe, it, expect, beforeEach, afterEach } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { platformFit } from "../src/publishing/fit.js"; import { createServer, type StudioServer } from "../src/api/server.js";

const by = (r: ReturnType<typeof platformFit>) => Object.fromEntries(r.map(x => [x.platform, x]));
describe("platformFit", () => {
  const ok = { durationMs: 30_000, width: 1080, height: 1920, sizeBytes: 20 * 1024 ** 2 };
  it("passes a normal 30 s vertical video everywhere", () => { for (const f of platformFit(ok)) { expect(f.status).toBe("ok"); expect(f.problems).toEqual([]); } });
  it("blocks what the platforms refuse: Shorts over 3 min, TikTok over 10 min, Instagram over 300 MB, wrong aspect, too short", () => {
    const long = by(platformFit({ ...ok, durationMs: 200_000 })); expect(long.youtube.status).toBe("blocked"); expect(long.youtube.problems[0]).toMatch(/too long/); expect(long.tiktok.status).toBe("ok");
    expect(by(platformFit({ ...ok, durationMs: 700_000 })).tiktok.status).toBe("blocked");
    expect(by(platformFit({ ...ok, sizeBytes: 400 * 1024 ** 2 })).instagram.problems.join()).toMatch(/MB/); expect(by(platformFit({ ...ok, sizeBytes: 400 * 1024 ** 2 })).tiktok.status).toBe("ok");
    expect(by(platformFit({ ...ok, width: 1920, height: 1080 })).tiktok.problems.join()).toMatch(/9:16/); expect(by(platformFit({ ...ok, durationMs: 1000 })).tiktok.problems.join()).toMatch(/too short/);
  });
  it("never guesses: unknown values and estimates warn instead of passing", () => {
    const f = by(platformFit({ durationMs: 30_000, width: 1080, height: 1920, estimated: true })); expect(f.tiktok.status).toBe("warn"); expect(f.tiktok.warnings.join()).toMatch(/file size not known/); expect(f.tiktok.warnings.join()).toMatch(/estimate/);
    expect(platformFit({})[0].warnings.join()).toMatch(/length not known/);
  });
  it("checks caption length and warns about hashtags a platform will drop", () => {
    const t = by(platformFit(ok, { caption: "x".repeat(2300), hashtags: ["a", "b", "c", "d", "e", "f", "g"] })); expect(t.tiktok.problems.join()).toMatch(/2300 characters/); expect(t.youtube.status).toBe("ok");
    expect(t.tiktok.warnings.join()).toMatch(/only 5 hashtags.*2 will be dropped/); expect(t.instagram.warnings.join()).not.toMatch(/hashtags/);
  });
});

let root: string, S: StudioServer; beforeEach(async () => { root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-fit-")); S = await createServer({ dataRoot: root, projectRoot: process.cwd() }); }); afterEach(async () => { await S.close(); });
const call = async (m: string, u: string, payload?: any) => { const r = await S.app.inject({ method: m as any, url: u, payload }); return { status: r.statusCode, body: r.json() as any }; };
describe("platform-fit endpoint", () => {
  it("estimates from the plan before rendering, and flags a recording too long for Shorts", async () => {
    const brief = { title: "T", idea: "An idea about cats.", durationSeconds: 15, styleId: "SF01" };
    const a = (await call("POST", "/api/creator/projects", { brief })).body; const f = await call("GET", `/api/creator/projects/${a.projectId}/platform-fit`); expect(f.status).toBe(200); expect(f.body.rendered).toBe(false);
    expect(f.body.platforms.map((x: any) => x.platform).sort()).toEqual(["instagram", "tiktok", "youtube"]); expect(f.body.platforms.every((x: any) => x.status === "warn" && x.problems.length === 0)).toBe(true);
    fs.mkdirSync(path.join(root, "voice"), { recursive: true }); // import path is only validated at run time; the plan alone is enough for the estimate
    const b = (await call("POST", "/api/creator/projects", { brief: { ...brief, voice: { engine: "import", file: "voice/rec_x.wav", durationSec: 200 } } })).body;
    const g = (await call("GET", `/api/creator/projects/${b.projectId}/platform-fit`)).body.platforms; expect(g.find((x: any) => x.platform === "youtube").status).toBe("blocked"); expect(g.find((x: any) => x.platform === "tiktok").problems).toEqual([]);
    expect((await call("GET", "/api/creator/projects/nope/platform-fit")).status).toBe(404);
  });
  it("uses an episode's caption and hashtags", async () => {
    const s = (await call("POST", "/api/series", { name: "S", bible: { premise: "p", durationSeconds: 15, hashtags: ["a", "b", "c", "d", "e", "f"] } })).body; const r = (await call("POST", `/api/series/${s.id}/episodes`, { episodes: [{ title: "E", idea: "i" }] })).body.results[0].episode;
    const f = (await call("GET", `/api/creator/projects/${r.projectId}/platform-fit`)).body.platforms.find((x: any) => x.platform === "tiktok"); expect(f.warnings.join()).toMatch(/only 5 hashtags/);
  });
});
