import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev: UI on :5173, proxying /api to the loopback API (npm run api, 127.0.0.1:4317).
export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5173, proxy: { "/api": { target: "http://127.0.0.1:4317" } } },
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false },
});
