import { describe, it, expect, beforeEach } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { z } from "zod";
import { registerNode, validateWorkflow, runWorkflow, RunStore, safeJoin, graphHash } from "../src/runtime/index.js"; import "../src/nodes/index.js";
import { buildTimeline, splitCaption, toSrt, trimTimeline } from "../src/nodes/timeline.js"; import { Script } from "../src/schema/index.js";

const counts: Record<string, number> = {};
const mk = (type: string, inT: any[], outT: any[], fn: (i: any, p: any) => any, extra: any = {}) => registerNode({ type, version: 1, label: type, category: "Test", description: "", inputs: inT, outputs: outT, paramsSchema: z.object({ v: z.number().default(0), fail: z.boolean().default(false) }).passthrough(), capabilities: { cpu: true, gpu: false, network: false, paid: false, mutates: false, cacheable: true }, async execute(_c, i, p) { counts[type] = (counts[type] ?? 0) + 1; if (p.fail) throw new Error("boom"); return fn(i, p); }, ...extra });
mk("test.num", [], [{ key: "out", type: "NUMBER" }], (_i, p) => ({ out: p.v }));
mk("test.str", [], [{ key: "out", type: "STRING" }], () => ({ out: "s" }));
mk("test.add", [{ key: "a", type: "NUMBER", required: true }, { key: "b", type: "NUMBER" }], [{ key: "out", type: "NUMBER" }], (i, p) => ({ out: (i.a as number) + ((i.b as number) ?? 0) + p.v }));
mk("test.sum", [{ key: "xs", type: "NUMBER", multiple: true, required: true }], [{ key: "out", type: "NUMBER" }], i => ({ out: (i.xs as number[]).reduce((a, b) => a + b, 0) }));
const N = (id: string, type: string, params: any = {}) => ({ id, type, version: 1, params, position: { x: 0, y: 0 } });
const E = (id: string, f: string, fp: string, t: string, tp: string) => ({ id, from: { nodeId: f, port: fp }, to: { nodeId: t, port: tp } });
const W = (nodes: any[], edges: any[], outputs: any[] = []) => ({ schemaVersion: 1, id: "t", revision: 1, name: "t", nodes, edges, outputs });
let root: string, store: RunStore;
beforeEach(() => { for (const k in counts) delete counts[k]; root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-test-")); store = new RunStore(root); });

describe("validation", () => {
  it("detects cycle", () => { const r = validateWorkflow(W([N("a", "test.add"), N("b", "test.add")], [E("1", "a", "out", "b", "a"), E("2", "b", "out", "a", "a")])); expect(r.issues.map(i => i.code)).toContain("CYCLE"); });
  it("detects type mismatch", () => { const r = validateWorkflow(W([N("s", "test.str"), N("a", "test.add")], [E("1", "s", "out", "a", "a")])); expect(r.issues.find(i => i.code === "TYPE_MISMATCH")?.nodeId).toBe("a"); });
  it("detects missing required input", () => { const r = validateWorkflow(W([N("a", "test.add")], [])); expect(r.issues.find(i => i.code === "MISSING_INPUT")).toMatchObject({ nodeId: "a", port: "a" }); });
  it("detects duplicate node id", () => { expect(validateWorkflow(W([N("a", "test.num"), N("a", "test.num")], [])).issues.map(i => i.code)).toContain("DUP_NODE"); });
  it("detects unknown node, dangling edge, cardinality", () => {
    expect(validateWorkflow(W([N("a", "nope")], [])).issues.map(i => i.code)).toContain("UNKNOWN_NODE");
    expect(validateWorkflow(W([N("a", "test.num")], [E("1", "a", "out", "zz", "a")])).issues.map(i => i.code)).toContain("DANGLING_EDGE");
    expect(validateWorkflow(W([N("a", "test.num"), N("b", "test.num"), N("c", "test.add")], [E("1", "a", "out", "c", "a"), E("2", "b", "out", "c", "a")])).issues.map(i => i.code)).toContain("CARDINALITY");
  });
  it("rejects > 200 nodes", () => { expect(validateWorkflow(W(Array.from({ length: 201 }, (_, i) => N("n" + i, "test.num")), [])).ok).toBe(false); });
  it("accepts the M1 voice fixture", () => { expect(validateWorkflow(JSON.parse(fs.readFileSync("tests/fixtures/m1-voice.workflow.json", "utf8"))).ok).toBe(true); });
  it("accepts the M1 fixture", () => { expect(validateWorkflow(JSON.parse(fs.readFileSync("tests/fixtures/m1-render.workflow.json", "utf8"))).ok).toBe(true); });
});

describe("execution", () => {
  const chain = () => W([N("a", "test.num", { v: 2 }), N("b", "test.num", { v: 3 }), N("c", "test.add"), N("d", "test.add", { v: 10 })], [E("1", "a", "out", "c", "a"), E("2", "b", "out", "c", "b"), E("3", "c", "out", "d", "a")], [{ nodeId: "d", port: "out" }]);
  it("topological schedule + branching result", async () => { const r = await runWorkflow(chain(), { dataRoot: root, store }); expect(r.status).toBe("succeeded"); expect(r.outputs.d.out).toBe(15); });
  it("multiple-cardinality input collects all edges", async () => { const r = await runWorkflow(W([N("a", "test.num", { v: 1 }), N("b", "test.num", { v: 2 }), N("s", "test.sum")], [E("1", "a", "out", "s", "xs"), E("2", "b", "out", "s", "xs")]), { dataRoot: root, store }); expect(r.outputs.s.out).toBe(3); });
  it("cache hit on rerun; descendants-only invalidation; layout change keeps cache", async () => {
    await runWorkflow(chain(), { dataRoot: root, store }); expect(counts["test.add"]).toBe(2);
    const r2 = await runWorkflow(chain(), { dataRoot: root, store }); expect(Object.values(r2.nodes).every(n => n.status === "cached")).toBe(true); expect(counts["test.add"]).toBe(2);
    const moved = chain(); moved.nodes[0].position = { x: 999, y: 999 }; expect(graphHash(moved as any)).toBe(graphHash(chain() as any));
    const edited = chain(); edited.nodes[0].params = { v: 5 }; const r3 = await runWorkflow(edited, { dataRoot: root, store });
    expect(r3.nodes.a.status).toBe("succeeded"); expect(r3.nodes.b.status).toBe("cached"); expect(r3.nodes.c.status).toBe("succeeded"); expect(r3.nodes.d.status).toBe("succeeded");
  });
  it("failure blocks descendants but independent branch completes", async () => {
    const wf = W([N("bad", "test.num", { fail: true }), N("after", "test.add"), N("ok", "test.num", { v: 1 }), N("ok2", "test.add")], [E("1", "bad", "out", "after", "a"), E("2", "ok", "out", "ok2", "a")]);
    const r = await runWorkflow(wf, { dataRoot: root, store }); expect(r.status).toBe("failed");
    expect(r.nodes.bad.status).toBe("failed"); expect(r.nodes.after.status).toBe("blocked"); expect(r.nodes.ok2.status).toBe("succeeded");
  });
  it("runs only the target's ancestor closure", async () => { const r = await runWorkflow(chain(), { dataRoot: root, store, targets: ["c"] }); expect(r.nodes.d).toBeUndefined(); expect(r.outputs.c.out).toBe(5); });
  it("cancellation skips remaining nodes", async () => { const ac = new AbortController(); ac.abort(); const r = await runWorkflow(chain(), { dataRoot: root, store, signal: ac.signal }); expect(r.status).toBe("cancelled"); expect(Object.values(r.nodes).every(n => n.status === "skipped")).toBe(true); });
  it("persists runs, node runs and monotonic events", async () => { const r = await runWorkflow(chain(), { dataRoot: root, store }); expect(store.nodeRuns(r.runId)).toHaveLength(4); const ev = store.events(r.runId); expect(ev.map((e: any) => e.seq)).toEqual(ev.map((_: any, i: number) => i + 1)); });
  it("recovers interrupted runs after restart", () => { store.createRun({ id: "x", workflowId: "t", revision: 1, graphHash: "h", graphJson: "{}", targets: [] }); const s2 = new RunStore(root); expect(s2.recoverInterrupted()).toBe(1); expect(s2.getRun("x").status).toBe("failed"); });
});

describe("safety", () => {
  it("blocks path traversal", () => { expect(() => safeJoin(root, "../etc/passwd")).toThrow(); expect(() => safeJoin(root, "a/b")).not.toThrow(); });
  it("load_script rejects absolute / .. paths", () => { expect(validateWorkflow(W([N("s", "core.load_script", { file: "/etc/passwd" })], [])).ok).toBe(false); expect(validateWorkflow(W([N("s", "core.load_script", { file: "../x.json" })], [])).ok).toBe(false); });
});

describe("timeline math + captions", () => {
  const script = Script.parse(JSON.parse(fs.readFileSync("tests/fixtures/last-lantern.script.json", "utf8")));
  it("scene frames are contiguous, end-exclusive and sum to total", () => { const tl = buildTimeline(script, { fps: 30, width: 1080, height: 1920, seed: 1 }); expect(tl.totalFrames).toBe(900); tl.scenes.forEach((s, i) => { if (i) expect(s.start).toBe(tl.scenes[i - 1].end); }); expect(tl.scenes.at(-1)!.end).toBe(900); });
  it("rejects total mismatch", () => { expect(() => buildTimeline({ ...script, totalFrames: 899 }, { fps: 30, width: 1080, height: 1920, seed: 1 })).toThrow(); });
  it("captions never overlap and cover each scene exactly", () => { const tl = buildTimeline(script, { fps: 30, width: 1080, height: 1920, seed: 1 }); for (const s of tl.scenes) { let p = 0; for (const c of s.captions) { expect(c.start).toBe(p); expect(c.end).toBeGreaterThan(c.start); p = c.end; } expect(p).toBe(s.end - s.start); } });
  it("caption chunks are balanced (no one-word orphans)", () => { for (const c of splitCaption("She steps forward and tells the truth. The lantern flares.", 210)) expect(c.text.split(" ").length).toBeGreaterThan(1); });
  it("opening trim and SRT", () => { const tl = trimTimeline(buildTimeline(script, { fps: 30, width: 1080, height: 1920, seed: 1 }), 240); expect(tl.totalFrames).toBe(240); expect(tl.scenes).toHaveLength(2); expect(toSrt(tl)).toMatch(/00:00:00,000 --> /); });
});

describe("approvals (no bypass, stale rejected)", () => {
  const wf = () => W([N("src", "core.script_inline", { script: JSON.parse(fs.readFileSync("tests/fixtures/last-lantern.script.json", "utf8")) }), N("ap", "review.approve_script"), N("st", "core.style_preset", { styleId: "SF01" }), N("tl", "core.scene_timeline")], [E("1", "src", "script", "ap", "in"), E("2", "ap", "pass", "tl", "script"), E("3", "st", "style", "tl", "style")]);
  it("waits without approval and blocks descendants", async () => { const r = await runWorkflow(wf(), { dataRoot: root, store }); expect(r.status).toBe("waiting_approval"); expect(r.nodes.tl.status).toBe("blocked"); });
  it("accepts matching hash, rejects stale hash", async () => {
    const r = await runWorkflow(wf(), { dataRoot: root, store }); const hash = (r.nodes.ap.outputs as any).__artifactHash;
    expect((await runWorkflow(wf(), { dataRoot: root, store, approvals: { ap: { artifactHash: hash, decision: "approve" } } })).status).toBe("succeeded");
    expect((await runWorkflow(wf(), { dataRoot: root, store, approvals: { ap: { artifactHash: "deadbeef", decision: "approve" } } })).status).toBe("waiting_approval");
    expect((await runWorkflow(wf(), { dataRoot: root, store, approvals: { ap: { artifactHash: hash, decision: "reject" } } })).status).toBe("failed");
  });
  it("policy: final render without gates is refused", async () => {
    const w = W([N("src", "core.script_inline", { script: JSON.parse(fs.readFileSync("tests/fixtures/last-lantern.script.json", "utf8")) }), N("st", "core.style_preset", { styleId: "SF01" }), N("tl", "core.scene_timeline"), N("r", "core.render_scenes", { final: true })], [E("1", "src", "script", "tl", "script"), E("2", "st", "style", "tl", "style"), E("3", "tl", "timeline", "r", "timeline"), E("4", "st", "style", "r", "style")]);
    const r = await runWorkflow(w, { dataRoot: root, store, services: { policy: { requireApprovals: true, requiredGates: 3 } } }); expect(r.nodes.r.status).toBe("failed"); expect(r.nodes.r.error).toMatch(/approval gates/);
  });
});
