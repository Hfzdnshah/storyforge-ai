// Read-only live check against the real Zernio API. Skipped unless STORYFORGE_ZERNIO_LIVE=1 and ZERNIO_API_KEY is set.
// Performs ONLY GET /accounts and GET /accounts/health. No post, upload, cancel or any other write is possible: liveWrites is false.
import { describe, it, expect } from "vitest";
import { ZernioProvider } from "../src/publishing/zernio.js";
const live = process.env.STORYFORGE_ZERNIO_LIVE === "1" && Boolean(process.env.ZERNIO_API_KEY);
describe.skipIf(!live)("Zernio live (read-only)", () => {
  it("lists connected accounts and health without writing anything", async () => {
    const p = new ZernioProvider({ liveWrites: false }); const accts = await p.listAccounts();
    expect(Array.isArray(accts)).toBe(true);
    for (const a of accts) { expect(typeof a.id).toBe("string"); expect(typeof a.platform).toBe("string"); expect(typeof a.canPost).toBe("boolean"); }
    console.log("live accounts:", accts.map(a => `${a.platform}:…${a.id.slice(-4)} canPost=${a.canPost}`).join(", ") || "none");
  });
  it("write paths remain blocked in this configuration", async () => {
    const p = new ZernioProvider({ liveWrites: false }); await expect(p.cancel("x", undefined as any)).rejects.toMatchObject({ kind: "unauthorized_write" });
  });
});
