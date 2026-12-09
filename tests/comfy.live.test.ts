import { describe, it, expect } from "vitest";
import { ComfyClient, comfyDoctorDetail } from "../src/comfy/index.js";

// Opt-in: STORYFORGE_COMFY_LIVE=1 [COMFY_URL=http://127.0.0.1:8188]. Read-only: probes only, never submits a prompt or downloads a model.
const live = process.env.STORYFORGE_COMFY_LIVE === "1";
describe.skipIf(!live)("live local ComfyUI (read-only probe)", () => {
  it("probes system_stats and object_info", async () => {
    const c = new ComfyClient({ baseUrl: process.env.COMFY_URL });
    const p = await c.probe();
    expect(p.version).toBeTruthy(); expect(p.nodeTypes).toContain("KSampler"); expect(p.nodeTypes).toContain("SaveImage");
    console.log(JSON.stringify({ version: p.version, devices: p.devices, nodeTypes: p.nodeTypes.length, checkpoints: p.checkpoints.slice(0, 10), fingerprint: p.fingerprint }, null, 2));
    expect((await c.queue()).running).toBeInstanceOf(Array);
  });
  it("doctor detail reports reachable", async () => { const d = await comfyDoctorDetail(); expect(d.reachable).toBe(true); expect(d.verified).toBe("live-probe"); });
});
