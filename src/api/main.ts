import path from "node:path";
import { createServer } from "./server.js";
const dataRoot = path.resolve(process.env.STORYFORGE_DATA ?? "data");
const port = Number(process.env.STORYFORGE_PORT ?? 4317);
const webDist = path.resolve("apps/web/dist");
const s = await createServer({ dataRoot, webDist, logger: true });
// loopback only, by design: never bind a non-local interface
await s.app.listen({ host: "127.0.0.1", port });
const stop = async () => { await s.close(); process.exit(0); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
