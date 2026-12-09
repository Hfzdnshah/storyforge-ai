import { describe, it, expect, beforeEach, afterEach } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createServer, type StudioServer } from "../src/api/server.js"; import { contrast, buildVariant, VariantError } from "../src/renderer/variants.js"; import { loadStyles } from "../src/renderer/styles.js";

let root: string, S: StudioServer; beforeEach(async () => { root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-var-")); S = await createServer({ dataRoot: root, projectRoot: process.cwd() }); }); afterEach(async () => { await S.close(); });
const call = async (m: string, u: string, payload?: any) => { const r = await S.app.inject({ method: m as any, url: u, payload }); let body: any; try { body = r.json(); } catch { body = undefined; } return { status: r.statusCode, body, raw: r.rawPayload, type: String(r.headers["content-type"] ?? "") }; };
const ids = async () => (await call("GET", "/api/styles")).body.map((s: any) => s.id);
const wait = async (id: string) => { for (let i = 0; i < 2000; i++) { const r = (await call("GET", `/api/runs/${id}`)).body; if (!["queued", "running"].includes(r.status)) return r; await new Promise(r => setTimeout(r, 25)); } throw new Error("timeout"); };

describe("custom style variants", () => {
  it("contrast maths", () => { expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 0); expect(contrast("#777777", "#777777")).toBeCloseTo(1, 5); });
  it("creates a saved variant of a built-in, listed with variantOf, never changing the built-in", async () => {
    const before = JSON.stringify(loadStyles().find(s => s.id === "SF01"));
    const r = await call("POST", "/api/styles/variants", { baseId: "SF01", name: "Night lantern", overrides: { palette: { captionPlate: "#102030", captionText: "#ffffff" }, typography: { size: 70, weight: 600 }, caption: { position: "center", safeMargins: { bottom: 0.25 } }, motion: { transitionFrames: 12 } } });
    expect(r.status).toBe(201); expect(r.body.style).toMatchObject({ id: "SF01-v1", name: "Night lantern", variantOf: "SF01", rendererKey: "sf01-lantern-fables", palette: { captionPlate: "#102030", captionText: "#ffffff", paper: "#f3e6cf" }, typography: { size: 70, weight: 600, family: "Inter" }, caption: { position: "center", maxLines: 3, safeMargins: { side: 0.08, top: 0.12, bottom: 0.25 } }, motion: { transitionFrames: 12 } });
    expect(await ids()).toEqual(expect.arrayContaining(["SF01", "SF01-v1"])); expect((await call("GET", "/api/styles")).body.find((s: any) => s.id === "SF01-v1").variantOf).toBe("SF01");
    expect(JSON.stringify(loadStyles().find(s => s.id === "SF01"))).toBe(before); expect((await call("POST", "/api/styles/variants", { baseId: "SF01", name: "Second", overrides: {} })).body.style.id).toBe("SF01-v2");
  });
  it("rejects unreadable captions, scene colours that renderers ignore, wild values, variants of variants and unknown bases; warns on weak contrast", async () => {
    expect((await call("POST", "/api/styles/variants", { baseId: "SF01", name: "x", overrides: { palette: { captionPlate: "#808080", captionText: "#888888" } } })).body.message).toMatch(/hard to read/);
    expect((await call("POST", "/api/styles/variants", { baseId: "SF01", name: "x", overrides: { palette: { glow: "#ffffff" } } })).status).toBe(422); // scene colours are hardcoded in renderers, so not offered
    for (const o of [{ typography: { size: 500 } }, { palette: { captionText: "red" } }, { motion: { tempo: 1 } }, { evil: 1 }, { typography: { weight: 900 } }]) expect((await call("POST", "/api/styles/variants", { baseId: "SF01", name: "x", overrides: o })).status).toBe(422);
    expect((await call("POST", "/api/styles/variants", { baseId: "NOPE", name: "x", overrides: {} })).status).toBe(422); expect((await call("POST", "/api/styles/variants", { baseId: "SF01", overrides: {} })).status).toBe(422);
    await call("POST", "/api/styles/variants", { baseId: "SF01", name: "ok", overrides: {} }); expect((await call("POST", "/api/styles/variants", { baseId: "SF01-v1", name: "x", overrides: {} })).status).toBe(422);
    const base = loadStyles().find(s => s.id === "SF01")!; const w = buildVariant(base, "SF01-v9", "w", { palette: { captionPlate: "#222222", captionText: "#777777" } }); expect(w.warnings[0]).toMatch(/4\.5:1/);
    expect(() => buildVariant({ ...base, variantOf: "SF01" } as any, "x-v1", "x", {})).toThrow(VariantError);
  });
  it("previews unsaved overrides and saved styles as PNG; changes show in the picture", async () => {
    const a = await call("POST", "/api/styles/preview", { baseId: "SF01", overrides: {} }); expect(a.status).toBe(200); expect(a.type).toMatch(/image\/png/); expect(a.raw.subarray(0, 4).toString("hex")).toBe("89504e47");
    const b = await call("POST", "/api/styles/preview", { baseId: "SF01", overrides: { palette: { captionPlate: "#ffffff", captionText: "#000000" }, caption: { position: "center" }, typography: { size: 80 } } }); expect(Buffer.compare(a.raw, b.raw)).not.toBe(0);
    expect((await call("POST", "/api/styles/preview", { styleId: "SF02" })).status).toBe(200); expect((await call("POST", "/api/styles/preview", { styleId: "nope" })).status).toBe(422); expect((await call("POST", "/api/styles/preview", { baseId: "SF01", overrides: { palette: { captionPlate: "#808080", captionText: "#888888" } } })).status).toBe(422);
  });
  it("a project can use a variant through the storyboard, and an in-use variant cannot be deleted", async () => {
    const v = (await call("POST", "/api/styles/variants", { baseId: "SF01", name: "Teal", overrides: { palette: { captionPlate: "#1f4f55", captionText: "#ffffff" } } })).body.style;
    const c = (await call("POST", "/api/creator/projects", { brief: { title: "T", idea: "An idea about cats.", durationSeconds: 15, styleId: v.id }, options: { finalScale: 0.25, previewScale: 0.25, openingSeconds: 2 } })).body;
    const run = (await call("POST", `/api/workflows/${c.workflowId}/runs`, { revision: 1 })).body.runId; const r1 = await wait(run); expect(r1.status).toBe("waiting_approval");
    const pend = r1.nodes.find((n: any) => n.status === "waiting_approval"); const ok = await call("POST", `/api/runs/${run}/approve`, { nodeId: pend.nodeId, artifactHash: pend.artifactHash, decision: "approve", actor: "owner" }); const r2 = await wait(ok.body.continuedRunId);
    expect(r2.status).toBe("waiting_approval"); expect(r2.nodes.find((n: any) => n.nodeId === "storyboard").status).toMatch(/succeeded|cached/); // the look gate: boards rendered with the variant
    const del = await call("DELETE", `/api/styles/variants/${v.id}`); expect(del.status).toBe(409); expect(await ids()).toContain(v.id);
    const free = (await call("POST", "/api/styles/variants", { baseId: "SF02", name: "Spare", overrides: {} })).body.style; expect((await call("DELETE", `/api/styles/variants/${free.id}`)).status).toBe(204); expect(await ids()).not.toContain(free.id);
    expect((await call("DELETE", `/api/styles/variants/${free.id}`)).status).toBe(404); expect((await call("DELETE", "/api/styles/variants/SF01")).status).toBe(404);
  }, 120000);
});
