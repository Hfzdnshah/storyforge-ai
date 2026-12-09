// Starts the real StoryForge API (loopback only) against a throwaway data dir, serving web/dist.
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { createServer } from "../../src/api/server.js";
import { MockProvider, mockAccount } from "../../src/publishing/index.js";
const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.SF_E2E_PORT ?? 4327);
const dataRoot = process.env.SF_E2E_DATA ?? fs.mkdtempSync(path.join(os.tmpdir(), "sf-e2e-"));
const s = await createServer({ dataRoot, projectRoot: path.resolve(here, "../.."), webDist: path.resolve(here, "../dist"),
  // dry-run only: in-memory mock provider, liveWrites off. No network.
  publishing: { provider: new MockProvider({ liveWrites: false, accounts: [mockAccount("acct_yt_demo_0001", "youtube"), mockAccount("acct_tt_demo_0002", "tiktok")] }) } });
await s.app.listen({ host: "127.0.0.1", port });
console.log(`READY http://127.0.0.1:${port} data=${dataRoot}`);
const stop = async () => { await s.close(); process.exit(0); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
